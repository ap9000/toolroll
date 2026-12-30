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

private func snapshot(label: String = "Studio Mac") throws -> CompanionSnapshot {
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

@Test("The phone's secret patterns are the Mac's SECRET_PATTERNS, source for source (src/secret-shapes.ts)")
func macPatternsInSync() throws {
    let text = try String(contentsOf: try repoFile("src/secret-shapes.ts"), encoding: .utf8)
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
    #expect(on.workspaceLabel == "Studio Mac")
    #expect(CompanionActivityContent(glance: on).workspaceLabel == "Studio Mac")
    #expect(on.hidingTitles().workspaceLabel == CompanionGlance.genericLabel)
}

// MARK: 3. A failed write or delete never leaves old titles readable (round 2: durable, fail closed)

final class FakeGlanceFiles: CompanionGlanceFiles, @unchecked Sendable {
    var glance: CompanionGlance?
    var marker: UInt64?
    var failSaveGlance = false
    var failDeleteGlance = false
    var failSaveMarker = false
    var failDeleteMarker = false
    var unreadableMarker = false
    var glanceSaves = 0

    func saveGlance(_ glance: CompanionGlance) throws {
        if failSaveGlance { throw CocoaError(.fileWriteOutOfSpace) }
        glanceSaves += 1
        self.glance = glance
    }
    func loadGlance() -> CompanionGlance? { glance }
    func glanceExists() -> Bool { glance != nil }
    func deleteGlance() throws {
        if failDeleteGlance { throw CocoaError(.fileWriteNoPermission) }
        glance = nil
    }
    func saveMarker(_ generation: UInt64) throws {
        if failSaveMarker { throw CocoaError(.fileWriteOutOfSpace) }
        marker = generation
    }
    func loadMarker() -> UInt64? { unreadableMarker ? nil : marker }
    func deleteMarker() throws {
        if failDeleteMarker { throw CocoaError(.fileWriteNoPermission) }
        marker = nil
    }
}

/// A flag whose writes never stick (UserDefaults persisting asynchronously, a full disk): the files alone must fail
/// closed.
final class BrokenScrubFlag: CompanionScrubFlag, @unchecked Sendable {
    var pending: Bool {
        get { false }
        set {}
    }
}

final class FakeScrubFlag: CompanionScrubFlag, @unchecked Sendable {
    var pending = false
}

private func titled() throws -> CompanionGlance { CompanionGlance(snapshot: try snapshot(), showTitles: true) }

@Test("Readers see a glance only when its generation matches the allowed marker")
func generationGate() throws {
    let files = FakeGlanceFiles()
    let flag = FakeScrubFlag()
    #expect(CompanionGlanceWriter.write(try titled(), files: files, flag: flag) == .written)
    let read = try #require(CompanionGlanceWriter.read(files: files, flag: flag))
    #expect(read.generation == files.marker && read.generation > 0)
    files.unreadableMarker = true
    #expect(CompanionGlanceWriter.read(files: files, flag: flag) == nil)
    files.unreadableMarker = false
    files.marker = (files.marker ?? 0) + 1
    #expect(CompanionGlanceWriter.read(files: files, flag: flag) == nil)
    #expect(CompanionGlanceWriter.needsCleanup(files: files, flag: flag))
}

@Test("A titles-off write that fails can't leave the titled glance readable, even with a flag that never sticks")
func failedWriteFailsClosed() throws {
    let files = FakeGlanceFiles()
    let flag = BrokenScrubFlag()
    #expect(CompanionGlanceWriter.write(try titled(), files: files, flag: flag) == .written)

    // The glance can't be written: the marker goes, so the old titled file is unreadable.
    files.failSaveGlance = true
    files.failDeleteGlance = true
    #expect(CompanionGlanceWriter.write(try titled().hidingTitles(), files: files, flag: flag) == .hidden)
    #expect(files.glance?.showsTitles == true)
    #expect(CompanionGlanceWriter.read(files: files, flag: flag) == nil)
    #expect(CompanionGlanceWriter.needsCleanup(files: files, flag: flag))
}

@Test("A write whose marker can't be saved stays hidden (new generation, old marker)")
func markerWriteFails() throws {
    let files = FakeGlanceFiles()
    let flag = BrokenScrubFlag()
    #expect(CompanionGlanceWriter.write(try titled(), files: files, flag: flag) == .written)
    files.failSaveMarker = true
    #expect(CompanionGlanceWriter.write(try titled().hidingTitles(), files: files, flag: flag) == .hidden)
    #expect(CompanionGlanceWriter.read(files: files, flag: flag) == nil)
    files.failSaveMarker = false
    #expect(CompanionGlanceWriter.write(try titled().hidingTitles(), files: files, flag: flag) == .written)
    #expect(CompanionGlanceWriter.read(files: files, flag: flag)?.showsTitles == false)
    #expect(!CompanionGlanceWriter.needsCleanup(files: files, flag: flag))
}

@Test("When nothing on disk can change, the outcome says exposed and the flag is raised")
func everythingFails() throws {
    let files = FakeGlanceFiles()
    let flag = FakeScrubFlag()
    #expect(CompanionGlanceWriter.write(try titled(), files: files, flag: flag) == .written)
    files.failSaveGlance = true
    files.failDeleteGlance = true
    files.failDeleteMarker = true
    #expect(CompanionGlanceWriter.write(try titled().hidingTitles(), files: files, flag: flag) == .exposed)
    #expect(flag.pending)
    #expect(CompanionGlanceWriter.read(files: files, flag: flag) == nil)
}

@Test("Removal: the marker goes first; a glance file that won't delete stays unreadable and needs cleanup")
func failedRemoveFailsClosed() throws {
    let files = FakeGlanceFiles()
    let flag = BrokenScrubFlag()
    #expect(CompanionGlanceWriter.write(try titled(), files: files, flag: flag) == .written)
    files.failDeleteGlance = true
    #expect(CompanionGlanceWriter.remove(files: files, flag: flag) == .hidden)
    #expect(CompanionGlanceWriter.read(files: files, flag: flag) == nil)
    #expect(CompanionGlanceWriter.needsCleanup(files: files, flag: flag))
    files.failDeleteGlance = false
    #expect(CompanionGlanceWriter.remove(files: files, flag: flag) == .removed)
    #expect(!CompanionGlanceWriter.needsCleanup(files: files, flag: flag))
}

@Test("Generations only go up, even when the clock goes back")
func generationsIncrease() throws {
    let files = FakeGlanceFiles()
    let flag = FakeScrubFlag()
    let late = Date(timeIntervalSince1970: 2_000_000_000)
    _ = CompanionGlanceWriter.write(try titled(), files: files, flag: flag, now: late)
    let first = try #require(files.marker)
    _ = CompanionGlanceWriter.write(try titled(), files: files, flag: flag, now: Date(timeIntervalSince1970: 1))
    #expect(try #require(files.marker) > first)
}

@Test("The file store round-trips the marker and refuses a damaged one")
func storeMarker() throws {
    let dir = FileManager.default.temporaryDirectory.appendingPathComponent("glance-\(UUID().uuidString)")
    defer { try? FileManager.default.removeItem(at: dir) }
    let store = CompanionGlanceStore(directory: dir)
    #expect(store.loadMarker() == nil)
    try store.saveMarker(42)
    #expect(store.loadMarker() == 42)
    try Data("{nope".utf8).write(to: dir.appendingPathComponent(CompanionGlanceStore.markerName))
    #expect(store.loadMarker() == nil)
    try store.deleteMarker()
    try store.deleteMarker()
    try store.deleteGlance()
    #expect(!store.glanceExists())
    // A version-1 file (no generation) is removed, never read.
    let legacy = dir.appendingPathComponent("glance-v1.json")
    try Data("{}".utf8).write(to: legacy)
    try store.saveGlance(CompanionGlance(snapshot: try snapshot(), showTitles: false))
    #expect(!FileManager.default.fileExists(atPath: legacy.path))
}

// MARK: 3b. Retrying never brings back an unpaired glance

@Test("A retry without a fresh snapshot only removes; it never rewrites the old file")
func retryNeverResurrects() throws {
    let files = FakeGlanceFiles()
    let flag = FakeScrubFlag()
    #expect(CompanionGlanceWriter.write(try titled(), files: files, flag: flag) == .written)
    files.failDeleteGlance = true
    #expect(CompanionGlanceWriter.remove(files: files, flag: flag) == .hidden)
    let saves = files.glanceSaves
    files.failDeleteGlance = false
    #expect(CompanionGlanceWriter.refresh(fresh: nil, files: files, flag: flag) == .removed)
    #expect(files.glanceSaves == saves)
    #expect(CompanionGlanceWriter.read(files: files, flag: flag) == nil)
    // With a fresh snapshot (paired, read this session) it writes that one.
    #expect(CompanionGlanceWriter.refresh(fresh: try titled().hidingTitles(), files: files, flag: flag) == .written)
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
    _ = queue.push(.lead(draft: "one"))
    _ = queue.push(.task("t-1"))
    _ = queue.push(.lead(draft: "two"))
    #expect(queue.takeAll { if case .lead = $0 { return true } else { return false } } == [.lead(draft: "one"), .lead(draft: "two")])
    #expect(queue.takeAll { _ in true } == [.task("t-1")])
    for i in 0..<(CompanionRouteQueue.limit + 5) { _ = queue.push(.task("t-\(i)")) }
    #expect(queue.count == CompanionRouteQueue.limit)
    var taps = CompanionRouteQueue()
    let now = ContinuousClock.now
    let macs = ["A", "B"].map { id in
        let record = PairedWorkspaceRecord(workspaceId: id, workspaceLabel: id, machineId: id, paths: [],
                                           macStaticPubBase64Url: "", deviceId: id, recoveryGeneration: "0", pairedAt: .distantPast)
        return PairedMac(id: id, record: record, label: nil, keyPrefix: "", lastUsedAt: .distantPast)
    }
    var data = CompanionProtectedData(available: false)
    func action(_ mac: String = "A", active: Bool = true, unlocked: Bool = true,
                connected: Bool = true, demo: Bool = false, elapsed: Duration = .zero) -> CompanionRouteQueue.AlertAction? {
        taps.alertAction(active: active, unlocked: unlocked, protectedData: data.available, connected: connected,
                         demo: demo, macs: macs, activeMac: mac, now: now + elapsed)
    }
    let tap = CompanionSystemRoute.alert(id: 7, scope: CompanionPushWithdrawal.scope(device: "B", id: 7))
    let newer = CompanionSystemRoute.alert(id: 8, scope: CompanionPushWithdrawal.scope(device: "A", id: 8))
    for _ in 0..<CompanionRouteQueue.limit { taps.push(tap, now: now) }
    #expect(action() == nil)
    let restored = data.changed(to: true, live: true)
    let duplicate = data.changed(to: true, live: true)
    #expect(restored && !duplicate)
    #expect(action(active: false) == nil)
    #expect(action(unlocked: false) == nil)
    #expect(action() == .switchMac("B"))
    taps.markAlertSwitched()
    #expect(action("B", connected: false) == nil)
    _ = data.changed(to: false, live: true)
    #expect(action("B") == nil)
    _ = data.changed(to: true, live: true)
    #expect(action("B", elapsed: .seconds(29)) == .open(7))
    #expect(action("B", elapsed: .seconds(30)) == .discard)
    #expect(action() == .discard)
    #expect(action(demo: true) == .discard)
    let accepted = taps.push(newer, now: now)
    #expect(accepted && action() == .open(8))
    let drafted = taps.push(.lead(draft: "keep this draft"))
    #expect(drafted && action() == nil)
    #expect(taps.takeAll { _ in true } == [.lead(draft: "keep this draft")])
    taps.push(tap, now: now)
    taps.push(.threads)
    #expect(action() == nil)
    taps.push(.alert(id: 7, scope: CompanionPushWithdrawal.scope(device: "demo", id: 7)), now: now)
    #expect(action(demo: true) == .open(7))
    #expect(action() == .unavailable)
    taps.cancelAlert()
    #expect(action(demo: true) == nil)
    taps.push(.taskAlert(task: "task-7", id: 7, scope: CompanionPushWithdrawal.scope(device: "B", id: 7)), now: now)
    #expect(action(demo: true) == .discard)
    #expect(action() == .switchMac("B"))
    taps.markAlertSwitched()
    #expect(action("B", connected: false) == nil)
    #expect(action("B", elapsed: .seconds(29)) == .task("task-7", 7))
    taps.push(.taskAlert(task: "task-7", id: 7), now: now)
    #expect(action(unlocked: false) == nil)
    #expect(action(active: false) == nil)
    #expect(action() == .ambiguous("task-7", 7))
    #expect(action("B") == .ambiguous("task-7", 7))
    #expect(action(demo: true) == .discard)
    for mac in macs {
        for connected in [false, true] {
            let legacy = taps.alertAction(active: true, unlocked: true, protectedData: true, connected: connected,
                                          demo: false, macs: [mac], activeMac: mac.id, now: now)
            #expect(legacy == (connected ? .task("task-7", 7) : nil))
        }
    }
    taps.push(.threads)
    #expect(action() == nil)
    // Drafts are never the ones dropped while navigation can go.
    var mixed = CompanionRouteQueue()
    _ = mixed.push(.lead(draft: "keep me"))
    for i in 0..<(CompanionRouteQueue.limit + 5) { _ = mixed.push(.running); _ = i }
    #expect(mixed.takeAll { if case .lead = $0 { return true } else { return false } } == [.lead(draft: "keep me")])
}

@Test("Drafts waiting are bounded: a full queue refuses a new draft instead of dropping an old one")
func draftsBounded() {
    var queue = CompanionRouteQueue()
    for i in 0..<CompanionRouteQueue.limit { let ok = queue.push(.lead(draft: "d\(i)")); #expect(ok) }
    let refusedDraft = queue.push(.lead(draft: "one too many")); #expect(!refusedDraft)
    let refusedNav = queue.push(.running); #expect(!refusedNav)
    #expect(queue.count == CompanionRouteQueue.limit)
    #expect(queue.takeAll { _ in true }.first == .lead(draft: "d0"))
    var nav = CompanionRouteQueue()
    for _ in 0..<(CompanionRouteQueue.limit + 3) { let ok = nav.push(.running); #expect(ok) }
    #expect(nav.count == CompanionRouteQueue.limit)
}

@Test("Held drafts are bounded, and a draft is accepted only while there's room for it")
func heldBounded() {
    var held = CompanionHeldDrafts()
    for i in 0..<CompanionHeldDrafts.limit { let ok = held.add("h\(i)", mac: "m"); #expect(ok) }
    let ok = held.add("overflow", mac: "m"); #expect(!ok)
    #expect(held.count == CompanionHeldDrafts.limit)
    let first = held.removeFirst()
    #expect(first == "h0")
    var queue = CompanionRouteQueue()
    #expect(CompanionHeldDrafts.acceptsDraft(queue: queue, held: held))
    var full = CompanionHeldDrafts()
    for i in 0..<CompanionHeldDrafts.limit { _ = full.add("x\(i)", mac: "m") }
    #expect(!CompanionHeldDrafts.acceptsDraft(queue: queue, held: full))
    for i in 0..<CompanionRouteQueue.limit { _ = queue.push(.lead(draft: "q\(i)")) }
    #expect(!CompanionHeldDrafts.acceptsDraft(queue: queue, held: CompanionHeldDrafts()))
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

@Test("a held Siri draft keeps the Mac it was chosen for, with one Mac paired too: Replace goes only into that pairing, or nowhere")
func heldDraftsKeepTheirMac() {
    // Codex NO-GO #5 and final #4: held text had no Mac (or none with one Mac paired), so after a switch, a new pairing
    // or a removal, Replace wrote into whichever Mac was on screen.
    var held = CompanionHeldDrafts()
    let addedB = held.add("for B", mac: "mac-b")
    #expect(addedB)
    let entry = held.firstEntry!
    #expect(entry == CompanionHeldDrafts.Entry(text: "for B", mac: "mac-b"))
    #expect(CompanionHeldDrafts.replaceTarget(entry, onScreen: "mac-b", paired: ["mac-b"]) == .here)
    #expect(CompanionHeldDrafts.replaceTarget(entry, onScreen: "mac-a", paired: ["mac-a", "mac-b"]) == .switchTo("mac-b"))
    // Its Mac removed (or replaced by a new pairing): nowhere.
    #expect(CompanionHeldDrafts.replaceTarget(entry, onScreen: "mac-a", paired: ["mac-a"]) == .gone)
    #expect(CompanionHeldDrafts.replaceTarget(entry, onScreen: nil, paired: []) == .gone)
}
