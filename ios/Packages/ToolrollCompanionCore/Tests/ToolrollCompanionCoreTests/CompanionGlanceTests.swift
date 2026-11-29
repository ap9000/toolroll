import Foundation
import Testing
@testable import ToolrollCompanionCore

// The glance the widgets, Live Activity and Siri read: built from the snapshot only, titles only when allowed, secrets
// never, and every route only navigates.

private func decode<T: Decodable>(_ type: T.Type, _ object: [String: Any]) throws -> T {
    try JSONDecoder().decode(T.self, from: JSONSerialization.data(withJSONObject: object))
}

private func row(_ id: String, _ title: String, rank: Int, label: String, project: String? = "toolroll") throws -> WorkRow {
    try decode(WorkRow.self, [
        "id": id, "title": title, "href": "/t/\(id)", "project": project as Any, "age": "3m",
        "status": ["label": label, "tone": rank == 0 ? "attention" : "live", "token": "x"],
        "word": ["word": label, "tone": ""], "ask": NSNull(), "chip": NSNull(), "group": "rest", "rank": rank,
        "check": NSNull(), "landed": NSNull(), "detail": NSNull(), "problem": NSNull(), "need": NSNull(), "waiting": NSNull(),
    ])
}

private func need(_ id: String, _ title: String, href: String, ask: String) throws -> NeedRow {
    try decode(NeedRow.self, [
        "id": id, "title": title, "href": href, "project": NSNull(), "age": "1h", "state": "needs", "ask": ask,
        "group": "decide", "reason": "free text from the Mac", "line": NSNull(), "action": NSNull(), "question": NSNull(),
    ])
}

private func snapshot(needs: [WorkRow] = [], other: [NeedRow] = [], running: [WorkRow] = [], runningNext: String? = nil,
                      done: [WorkRow] = [], needsCount: Int? = nil, savedAt: Date = Date(timeIntervalSince1970: 1_800_000_000)) -> CompanionSnapshot {
    CompanionSnapshot(
        machineId: "m-secret-id", deviceId: "d-secret-id", savedAt: savedAt, workspaceLabel: "Studio Mac",
        consoleUrl: "http://192.168.1.20:4180", needsCount: needsCount,
        inbox: [
            "needs-you": InboxPage(rows: needs, otherNeeds: other, next: nil),
            "running": InboxPage(rows: running, otherNeeds: [], next: runningNext),
            "completed": InboxPage(rows: done, otherNeeds: [], next: nil),
        ]
    )
}

@Test("Titles off (the default): counts and state words only; no titles, projects, pairing ids or console address")
func glanceTitlesOff() throws {
    let snap = snapshot(
        needs: [try row("t-1", "Rotate the billing webhook", rank: 0, label: "Plan ready")],
        other: [try need("n-1", "Release 0.9.131", href: "/releases/7", ask: "release")],
        running: [try row("t-2", "Speed up CI", rank: 1, label: "Building")], needsCount: 2
    )
    let glance = CompanionGlance(snapshot: snap, showTitles: false)
    #expect(glance.needsCount == 2)
    #expect(glance.needs.map(\.status) == ["Plan ready", "Release waiting"])
    #expect(glance.needs.allSatisfy { $0.title == nil && $0.project == nil })
    #expect(glance.needs[1].taskId == nil)
    #expect(glance.running.first?.taskId == "t-2")
    let json = String(decoding: try JSONEncoder().encode(glance), as: UTF8.self)
    for leaked in ["Rotate", "billing", "Release 0.9", "Speed up", "toolroll", "m-secret-id", "d-secret-id", "192.168", "free text"] {
        #expect(!json.contains(leaked), "glance JSON leaked \(leaked)")
    }
}

@Test("Titles on: titles and projects, cut to one line, three rows per list, last result from Done")
func glanceTitlesOn() throws {
    let long = String(repeating: "word ", count: 40) + "\nsecond line"
    let snap = snapshot(
        needs: try (1...5).map { try row("t-\($0)", $0 == 1 ? long : "Need \($0)", rank: 0, label: "Plan ready") },
        running: [try row("t-r", "Speed up CI", rank: 1, label: "Building")], runningNext: "cursor",
        done: [try row("t-d", "Fix login", rank: 3, label: "Landed")]
    )
    let glance = CompanionGlance(snapshot: snap, showTitles: true)
    #expect(glance.needs.count == CompanionGlance.maxItems)
    #expect(glance.needsCount == 5)
    let first = try #require(glance.needs.first?.title)
    #expect(first.count <= CompanionGlance.maxTitle && first.hasSuffix("…") && !first.contains("\n"))
    #expect(glance.needs[1].project == "toolroll")
    #expect(glance.runningCount == 1 && glance.runningMore)
    #expect(glance.lastResult?.title == "Fix login")
    #expect(glance.topTask?.taskId == "t-1")
    #expect(glance.openableTasks.map(\.taskId) == ["t-1", "t-2", "t-3", "t-r", "t-d"])
}

@Test("Turning titles off scrubs a stored glance: no titles or projects remain")
func glanceHidingTitles() throws {
    let snap = snapshot(needs: [try row("t-1", "Rotate keys", rank: 0, label: "Plan ready")],
                        running: [try row("t-2", "Speed up CI", rank: 1, label: "Building")], done: [try row("t-3", "Fix login", rank: 3, label: "Landed")])
    let hidden = CompanionGlance(snapshot: snap, showTitles: true).hidingTitles()
    #expect(hidden == CompanionGlance(snapshot: snap, showTitles: false))
}

@Test("A waiting ask names its task from the console href; unsafe ids never travel")
func glanceTaskIds() throws {
    #expect(CompanionTaskId.fromHref("/t/abc_12-x#plan") == "abc_12-x")
    #expect(CompanionTaskId.fromHref("/t/abc?x=1") == "abc")
    #expect(CompanionTaskId.fromHref("/releases/3") == nil)
    #expect(CompanionTaskId.fromHref("/t/../etc") == nil)
    #expect(CompanionTaskId.valid("a b") == nil)
    let glance = CompanionGlance(snapshot: snapshot(needs: [try row("bad id/x", "T", rank: 0, label: "Plan ready")],
                                                    other: [try need("n", "Q", href: "/t/t-9", ask: "answer")]), showTitles: true)
    #expect(glance.needs[0].taskId == nil && glance.needs[0].id == "row")
    #expect(glance.needs[1].taskId == "t-9" && glance.needs[1].status == "Question for you")
}

// MARK: - Secrets (the shared table)

private struct SecretRow: Decodable {
    let name: String
    let text: String
    let secret: Bool
    let body: String?
}

private func secretTable(file: String = #filePath) throws -> [SecretRow] {
    var dir = URL(fileURLWithPath: file).deletingLastPathComponent()
    while dir.path != "/" {
        let candidate = dir.appendingPathComponent("test/fixtures/companion-secrets.json")
        if FileManager.default.fileExists(atPath: candidate.path) {
            struct Table: Decodable { let cases: [SecretRow] }
            return try JSONDecoder().decode(Table.self, from: Data(contentsOf: candidate)).cases
        }
        dir.deleteLastPathComponent()
    }
    throw CocoaError(.fileNoSuchFile)
}

@Test("The shared secret table: the phone flags exactly what the Mac flags (plus its phone-only shapes)")
func secretTableAgrees() throws {
    let rows = try secretTable()
    #expect(rows.count >= 15)
    for row in rows {
        #expect(CompanionSecretRedactor.containsSecret(row.text) == row.secret, "\(row.name)")
    }
}

@Test("No secret body survives on any system surface: widget glance, Live Activity, Siri answers, the Shortcuts picker")
func secretBodiesNeverSurvive() throws {
    for entry in try secretTable() where entry.secret {
        let body = try #require(entry.body)
        #expect(CompanionSecretRedactor.displayLine(entry.text, limit: 80) == CompanionSecretRedactor.mask, "\(entry.name)")
        #expect(CompanionSecretRedactor.redact(entry.text) == CompanionSecretRedactor.mask, "\(entry.name)")

        let snap = snapshot(
            needs: [try row("t-1", entry.text, rank: 0, label: "Plan ready", project: entry.text)],
            other: [try need("n-1", entry.text, href: "/t/t-2", ask: "approve")],
            running: [try row("t-3", entry.text, rank: 1, label: entry.text)],
            done: [try row("t-4", entry.text, rank: 3, label: "Landed")]
        )
        var withLabel = snap
        withLabel.workspaceLabel = entry.text
        let glance = CompanionGlance(snapshot: withLabel, showTitles: true)
        let surfaces = [
            String(decoding: try JSONEncoder().encode(glance), as: UTF8.self),
            String(decoding: try JSONEncoder().encode(CompanionActivityContent(glance: glance)), as: UTF8.self),
            CompanionGlanceWords.needsAnswer(glance, now: glance.savedAt),
            CompanionGlanceWords.runningAnswer(glance, now: glance.savedAt),
        ] + glance.openableTasks.map(CompanionGlanceWords.entityName)
        for text in surfaces {
            #expect(!text.contains(body), "\(entry.name) leaked into \(text)")
        }
    }
}

@Test("Plain text passes through the redactor untouched")
func plainTextKept() {
    #expect(CompanionSecretRedactor.displayLine("  Add retry\tto the\nworker ", limit: 80) == "Add retry to the worker")
    #expect(CompanionSecretRedactor.displayLine("   ", limit: 80) == nil)
    #expect(CompanionSecretRedactor.displayLine("abcdef", limit: 4) == "abc…")
}

// MARK: - Store

@Test("The App Group store round-trips, refuses another version and deletes")
func glanceStore() throws {
    let dir = FileManager.default.temporaryDirectory.appendingPathComponent("glance-\(UUID().uuidString)")
    defer { try? FileManager.default.removeItem(at: dir) }
    let store = CompanionGlanceStore(directory: dir)
    #expect(store.loadGlance() == nil)
    let glance = CompanionGlance(snapshot: snapshot(needs: [try row("t-1", "A", rank: 0, label: "Plan ready")]), showTitles: true)
    try store.saveGlance(glance)
    #expect(store.loadGlance() == glance)
    var other = glance
    other.v = 99
    try store.saveGlance(other)
    #expect(store.loadGlance() == nil)
    try store.deleteGlance()
    #expect(store.loadGlance() == nil)
    #expect(CompanionGlanceStore.appGroup(nil) == nil)
    #expect(CompanionGlanceStore.appGroup("$(TOOLROLL_APP_GROUP)") == nil)
}

// MARK: - Routes

@Test("Deep links only navigate, parse strictly and never carry a draft")
func routes() {
    #expect(CompanionSystemRoute.needsYou.url.absoluteString == "toolroll://needs-you")
    #expect(CompanionSystemRoute.task("t-1").url.absoluteString == "toolroll://task/t-1")
    #expect(CompanionSystemRoute.lead(draft: "ship it").url.absoluteString == "toolroll://lead")
    for route in [CompanionSystemRoute.needsYou, .running, .task("abc_1-2"), .lead(draft: nil)] {
        #expect(CompanionSystemRoute(url: route.url) == route)
    }
    for bad in ["toolroll://lead?draft=approve", "toolroll://task/a%20b", "toolroll://task/", "toolroll://approve/t-1",
                "https://needs-you", "toolroll://user:pw@needs-you", "toolroll://needs-you#x", "toolroll://task/a/b",
                "toolroll://needs-you:99"] {
        #expect(CompanionSystemRoute(url: URL(string: bad)!) == nil, "\(bad)")
    }
}

@Test("Ask the lead: the same limits as a send, and an unsent draft is kept")
func leadDraft() {
    #expect(CompanionLeadDraft.validate("  what's blocking the release?  ") == .success("what's blocking the release?"))
    #expect(CompanionLeadDraft.validate(" \n ") == .failure(.empty))
    #expect(CompanionLeadDraft.validate(String(repeating: "a", count: 2001)) == .failure(.tooLong(2001)))
    #expect(CompanionLeadDraft.validate("use ghp_abcdefghijklmnopqrstuvwxyz0123456789") == .failure(.looksLikeSecret))
    #expect(CompanionLeadDraft.merged(existing: "", incoming: "new") == "new")
    #expect(CompanionLeadDraft.merged(existing: "half typed", incoming: "new") == "half typed\n\nnew")
    #expect(CompanionLeadDraft.merged(existing: "same", incoming: "same") == "same")
    #expect(CompanionLeadDraft.merged(existing: String(repeating: "a", count: 1999), incoming: "bb") == nil)
}

// MARK: - Words

@Test("Siri's answers: counts with titles off, names with titles on, age once stale, a clear line before the first sync")
func answers() throws {
    let saved = Date(timeIntervalSince1970: 1_800_000_000)
    let snap = snapshot(
        needs: [try row("t-1", "Rotate keys", rank: 0, label: "Plan ready"), try row("t-2", "Fix CI", rank: 0, label: "Ready to review")],
        running: [try row("t-3", "Speed up builds", rank: 1, label: "Building")], needsCount: 3, savedAt: saved
    )
    let off = CompanionGlance(snapshot: snap, showTitles: false)
    #expect(CompanionGlanceWords.needsAnswer(off, now: saved) == "3 things need you. Open Toolroll to see what.")
    #expect(CompanionGlanceWords.runningAnswer(off, now: saved) == "1 task is running.")
    let on = CompanionGlance(snapshot: snap, showTitles: true)
    #expect(CompanionGlanceWords.needsAnswer(on, now: saved) == "3 things need you: Rotate keys, plan ready and Fix CI, ready to review, and 1 more.")
    #expect(CompanionGlanceWords.runningAnswer(on, now: saved.addingTimeInterval(20 * 60)) == "1 task is running (as of 20 minutes ago): Speed up builds.")
    #expect(CompanionGlanceWords.needsAnswer(nil, now: saved).hasPrefix("Toolroll hasn't shown anything yet"))
    let empty = CompanionGlance(snapshot: snapshot(savedAt: saved), showTitles: true)
    #expect(CompanionGlanceWords.needsAnswer(empty, now: saved.addingTimeInterval(3 * 3600)) == "Nothing needs you (as of 3 hours ago).")
    #expect(CompanionGlanceWords.needsHeadline(1) == "1 needs you")
    #expect(CompanionGlanceWords.runningHeadline(2, more: true) == "2+ running")
    #expect(CompanionGlanceWords.entityName(off.needs[0]) == "Plan ready · t-1")
}

// MARK: - Live Activity

@Test("Live Activity content: counts, the task a tap opens, and no title unless titles are on")
func activityContent() throws {
    let snap = snapshot(needs: [try row("t-1", "Rotate keys", rank: 0, label: "Plan ready")],
                        running: [try row("t-3", "Speed up builds", rank: 1, label: "Building")])
    let off = CompanionActivityContent(glance: CompanionGlance(snapshot: snap, showTitles: false))
    #expect(off.topTaskId == "t-1" && off.topTitle == nil && off.topNeedsYou && off.route == .task("t-1"))
    let on = CompanionActivityContent(glance: CompanionGlance(snapshot: snap, showTitles: true))
    #expect(on.topTitle == "Rotate keys")
    let runningOnly = CompanionActivityContent(glance: CompanionGlance(snapshot: snapshot(running: [try row("t-3", "B", rank: 1, label: "Building")]), showTitles: true))
    #expect(!runningOnly.topNeedsYou && runningOnly.route == .task("t-3"))
    #expect(!CompanionActivityContent(glance: CompanionGlance(snapshot: snapshot(), showTitles: true)).isActive)
}

@Test("Live Activity plan: start only in front, update on change, end when idle or turned off")
func activityPlan() throws {
    let busy = CompanionActivityContent(glance: CompanionGlance(snapshot: snapshot(running: [try row("t", "B", rank: 1, label: "Building")]), showTitles: false))
    let idle = CompanionActivityContent(glance: CompanionGlance(snapshot: snapshot(), showTitles: false))
    var changed = busy
    changed.needsCount = 1
    #expect(CompanionActivityPlan.decide(current: nil, next: busy, enabled: true, canStart: true) == .start(busy))
    #expect(CompanionActivityPlan.decide(current: nil, next: busy, enabled: true, canStart: false) == .none)
    #expect(CompanionActivityPlan.decide(current: busy, next: busy, enabled: true, canStart: false) == .none)
    #expect(CompanionActivityPlan.decide(current: busy, next: changed, enabled: true, canStart: false) == .update(changed))
    #expect(CompanionActivityPlan.decide(current: busy, next: idle, enabled: true, canStart: true) == .end)
    #expect(CompanionActivityPlan.decide(current: busy, next: busy, enabled: false, canStart: true) == .end)
    #expect(CompanionActivityPlan.decide(current: busy, next: nil, enabled: true, canStart: true) == .end)
    #expect(CompanionActivityPlan.decide(current: nil, next: idle, enabled: true, canStart: true) == .none)
}
