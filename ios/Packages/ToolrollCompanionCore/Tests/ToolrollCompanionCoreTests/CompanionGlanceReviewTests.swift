import Foundation
import Testing
@testable import ToolrollCompanionCore

// Review round 1 (Codex, a14e6748): Unicode boundaries, the hostname with titles off, failed scrubs, task ids with a
// trailing newline, Ask-the-lead drafts that don't fit, and titles spoken while locked.

private func repoFile(_ relative: String, file: String = #filePath) throws -> URL {
    var dir = URL(fileURLWithPath: file).deletingLastPathComponent()
    while dir.path != "/" {
        let candidate = dir.appendingPathComponent(relative)
        if FileManager.default.fileExists(atPath: candidate.path) { return candidate }
        dir.deleteLastPathComponent()
    }
    throw CocoaError(.fileNoSuchFile)
}

private func decode<T: Decodable>(_ type: T.Type, _ object: [String: Any]) throws -> T {
    try JSONDecoder().decode(T.self, from: JSONSerialization.data(withJSONObject: object))
}

private func row(_ id: String, _ title: String, rank: Int) throws -> WorkRow {
    try decode(WorkRow.self, [
        "id": id, "title": title, "href": "/t/\(id)", "project": "toolroll", "age": "3m",
        "status": ["label": "Plan ready", "tone": "attention", "token": "x"],
        "word": ["word": "Plan ready", "tone": ""], "ask": NSNull(), "chip": NSNull(), "group": "rest", "rank": rank,
        "check": NSNull(), "landed": NSNull(), "detail": NSNull(), "problem": NSNull(), "need": NSNull(), "waiting": NSNull(),
    ])
}

private func snapshot(label: String = "Alice's MacBook Pro") throws -> CompanionSnapshot {
    CompanionSnapshot(
        machineId: "m", deviceId: "d", savedAt: Date(timeIntervalSince1970: 1_800_000_000), workspaceLabel: label,
        needsCount: 1,
        inbox: [
            "needs-you": InboxPage(rows: [try row("t-1", "Rotate keys", rank: 0)], otherNeeds: [], next: nil),
            "running": InboxPage(rows: [try row("t-2", "Speed up CI", rank: 1)], otherNeeds: [], next: nil),
        ]
    )
}

// MARK: 1. Secret shapes: the Mac's list, with JavaScript's ASCII word boundaries

@Test("The phone's secret patterns are the Mac's SECRET_PATTERNS, source for source (src/evidence.ts)")
func macPatternsInSync() throws {
    let text = try String(contentsOf: try repoFile("src/evidence.ts"), encoding: .utf8)
    let start = try #require(text.range(of: "export const SECRET_PATTERNS"))
    let end = try #require(text.range(of: "];", range: start.upperBound..<text.endIndex))
    let block = text[start.upperBound..<end.lowerBound]
    var mac: [CompanionSecretRedactor.JSPattern] = []
    for line in block.split(separator: "\n") {
        guard let open = line.range(of: "pattern: /"), let close = line.range(of: " }", options: .backwards) else { continue }
        let literal = line[open.upperBound..<close.lowerBound]
        let slash = try #require(literal.lastIndex(of: "/"))
        mac.append(.init(source: String(literal[..<slash]), flags: String(literal[literal.index(after: slash)...])))
    }
    #expect(mac.count >= 14)
    #expect(CompanionSecretRedactor.macPatterns == mac)
}

@Test("JavaScript's \\b is ASCII-only: a Unicode letter next to a key is still a boundary")
func asciiBoundaries() {
    #expect(CompanionSecretRedactor.containsSecret("éghp_abcdefghijklmnopqrstuvwxyz0123456789"))
    #expect(CompanionSecretRedactor.containsSecret("éAKIAABCDEFGHIJKLMNOP"))
    #expect(CompanionSecretRedactor.containsSecret("AKIAABCDEFGHIJKLMNOPß"))
    #expect(!CompanionSecretRedactor.containsSecret("_ghp_abcdefghijklmnopqrstuvwxyz0123456789"))
    #expect(CompanionLeadDraft.validate("ask about éghp_abcdefghijklmnopqrstuvwxyz0123456789") == .failure(.looksLikeSecret))
}

// MARK: 2. Titles off never shows the Mac's name

@Test("Titles off: the workspace label is generic in the glance, the Live Activity and after hidingTitles")
func genericLabelWithTitlesOff() throws {
    let off = CompanionGlance(snapshot: try snapshot(), showTitles: false)
    #expect(off.workspaceLabel == CompanionGlance.genericLabel)
    let content = CompanionActivityContent(glance: off)
    #expect(content.workspaceLabel == CompanionGlance.genericLabel)
    for json in [try JSONEncoder().encode(off), try JSONEncoder().encode(content)] {
        #expect(!String(decoding: json, as: UTF8.self).contains("Alice"))
    }
    let on = CompanionGlance(snapshot: try snapshot(), showTitles: true)
    #expect(on.workspaceLabel == "Alice's MacBook Pro")
    #expect(CompanionActivityContent(glance: on).workspaceLabel == "Alice's MacBook Pro")
    #expect(on.hidingTitles().workspaceLabel == CompanionGlance.genericLabel)
}

// MARK: 3. A failed write or delete never leaves old titles readable

final class FakeGlanceFiles: CompanionGlanceFiles, @unchecked Sendable {
    var stored: CompanionGlance?
    var failSave = false
    var failDelete = false
    func save(_ glance: CompanionGlance) throws {
        if failSave { throw CocoaError(.fileWriteOutOfSpace) }
        stored = glance
    }
    func delete() throws {
        if failDelete { throw CocoaError(.fileWriteNoPermission) }
        stored = nil
    }
    func load() -> CompanionGlance? { stored }
}

final class FakeScrubFlag: CompanionScrubFlag, @unchecked Sendable {
    var pending = false
}

@Test("A failed write removes the old glance; if that fails too, the scrub stays pending and readers see nothing")
func failedWritesScrub() throws {
    let titled = CompanionGlance(snapshot: try snapshot(), showTitles: true)
    let files = FakeGlanceFiles()
    let flag = FakeScrubFlag()
    #expect(CompanionGlanceWriter.write(titled, files: files, flag: flag) == .written)
    #expect(CompanionGlanceWriter.read(files: files, flag: flag) == titled)

    files.failSave = true
    #expect(CompanionGlanceWriter.write(titled.hidingTitles(), files: files, flag: flag) == .removedAfterFailure)
    #expect(files.stored == nil && !flag.pending)

    files.stored = titled
    files.failDelete = true
    #expect(CompanionGlanceWriter.write(titled.hidingTitles(), files: files, flag: flag) == .scrubPending)
    #expect(flag.pending)
    #expect(CompanionGlanceWriter.read(files: files, flag: flag) == nil)

    // The next good write clears it.
    files.failSave = false
    #expect(CompanionGlanceWriter.write(titled.hidingTitles(), files: files, flag: flag) == .written)
    #expect(!flag.pending)
    #expect(CompanionGlanceWriter.read(files: files, flag: flag)?.showsTitles == false)
}

@Test("Removing on unpair: a delete that fails leaves the scrub pending")
func failedRemoveScrub() throws {
    let files = FakeGlanceFiles()
    let flag = FakeScrubFlag()
    files.stored = CompanionGlance(snapshot: try snapshot(), showTitles: true)
    files.failDelete = true
    #expect(CompanionGlanceWriter.remove(files: files, flag: flag) == .scrubPending)
    #expect(CompanionGlanceWriter.read(files: files, flag: flag) == nil)
    files.failDelete = false
    #expect(CompanionGlanceWriter.remove(files: files, flag: flag) == .removed)
    #expect(!flag.pending)
}

@Test("The file store reports a failed delete (a missing file is fine)")
func storeDeleteThrows() throws {
    let dir = FileManager.default.temporaryDirectory.appendingPathComponent("glance-\(UUID().uuidString)")
    defer { try? FileManager.default.removeItem(at: dir) }
    let store = CompanionGlanceStore(directory: dir)
    try store.delete()
    try store.save(CompanionGlance(snapshot: try snapshot(), showTitles: false))
    try store.delete()
    #expect(store.load() == nil)
}

// MARK: 4. Task ids end where the string ends

@Test("A task id with a trailing newline is refused, in links and anywhere else")
func taskIdTrailingNewline() {
    #expect(CompanionTaskId.valid("abc\n") == nil)
    #expect(CompanionTaskId.valid("abc\r\n") == nil)
    #expect(CompanionSystemRoute(url: URL(string: "toolroll://task/abc%0A")!) == nil)
    #expect(CompanionSystemRoute(url: URL(string: "toolroll://task/abc%0D%0A")!) == nil)
    #expect(CompanionHandoff.taskURL(consoleUrl: "http://127.0.0.1:4180", taskId: "abc\n") == nil)
}

// MARK: 5. Ask the lead says what happened, keeps what didn't fit, and queues

@Test("A draft that doesn't fit is held for review, never dropped")
func leadDraftHeld() {
    #expect(CompanionLeadDraft.apply(existing: "", incoming: "hi") == .filled("hi"))
    #expect(CompanionLeadDraft.apply(existing: "half", incoming: "hi") == .filled("half\n\nhi"))
    let full = String(repeating: "a", count: 1999)
    #expect(CompanionLeadDraft.apply(existing: full, incoming: "bb") == .held("bb"))
}

@Test("Routes queue (bounded) instead of overwriting; each tab takes its own in order")
func routeQueue() {
    var queue = CompanionRouteQueue()
    queue.push(.lead(draft: "one"))
    queue.push(.task("t-1"))
    queue.push(.lead(draft: "two"))
    #expect(queue.takeAll { if case .lead = $0 { return true } else { return false } } == [.lead(draft: "one"), .lead(draft: "two")])
    #expect(queue.takeAll { _ in true } == [.task("t-1")])
    for i in 0..<(CompanionRouteQueue.limit + 5) { queue.push(.task("t-\(i)")) }
    #expect(queue.count == CompanionRouteQueue.limit)
    // Drafts are never the ones dropped while navigation can go.
    var mixed = CompanionRouteQueue()
    mixed.push(.lead(draft: "keep me"))
    for i in 0..<(CompanionRouteQueue.limit + 5) { mixed.push(.running); _ = i }
    #expect(mixed.takeAll { if case .lead = $0 { return true } else { return false } } == [.lead(draft: "keep me")])
}

// MARK: Siri while locked

@Test("While the iPhone is locked, answers use counts only even with titles on")
func lockedSpeech() throws {
    let on = CompanionGlance(snapshot: try snapshot(), showTitles: true)
    #expect(on.visible(locked: false) == on)
    let locked = on.visible(locked: true)
    #expect(locked.showsTitles == false && locked.workspaceLabel == CompanionGlance.genericLabel)
    #expect(!CompanionGlanceWords.needsAnswer(locked, now: on.savedAt).contains("Rotate keys"))
}
