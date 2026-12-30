import CryptoKit
import Foundation
import Testing
import ToolrollShared
@testable import ToolrollCompanionCore

// MARK: - Result evidence (task.result, task.result.image)

@Test("A result's evidence decodes as the Mac's phone handler writes it (test/fixtures/companion-work-result.json)")
func resultEvidenceFixtureDecodes() throws {
    let evidence = try JSONDecoder().decode(TaskResultEvidence.self, from: repoFixture("companion-work-result.json"))
    #expect(evidence.screenshots.map(\.artifact) == [11, 12])
    #expect(evidence.screenshots.map(\.mime) == ["image/png", "image/png"])
    let checks = try #require(evidence.checks)
    #expect(checks.failed)
    #expect(evidence.revision == nil)
    #expect(evidence.outputArtifact != nil && evidence.proof?.first?.artifact == evidence.outputArtifact)
    #expect(checks.command == "npm test")
    #expect(checks.label == "Check failed · exit 1")
    #expect(checks.lines.last == .init(line: try #require(checks.failingLine), text: "AssertionError: expected 10.04 to be 10.05"))
    #expect(!evidence.isEmpty)
    let report = #"{"version":1,"task":"cart","run":4,"screenshots":[],"unavailableScreens":1}"#
    let missing = try JSONDecoder().decode(TaskResultEvidence.self, from: Data(report.utf8))
    #expect(!missing.isEmpty && missing.unavailableScreens == 1)
}

@Test("The demo result has two screenshots whose bytes load, and a failed-check variant for journeys")
func demoResultEvidence() async throws {
    let source: any CompanionDataSource = DemoCompanionSource(latency: .zero)
    let old = try CompanionDemoFixtures.steps(task: CompanionDemoFixtures.reviewTask)
    #expect(old.resultAsk == nil && old.review?.run == 38)
    let evidence = try await source.taskResult(task: CompanionDemoFixtures.reviewTask, run: nil)
    #expect(evidence.screenshots.count == 2)
    #expect(evidence.homeScreenshot(task: CompanionDemoFixtures.reviewTask, run: 38)?.artifact == CompanionDemoResult.afterArtifact)
    #expect(evidence.homeScreenshot(task: CompanionDemoFixtures.doneTask, run: 38) == nil)
    #expect(evidence.homeScreenshot(task: CompanionDemoFixtures.reviewTask, run: 39) == nil)
    #expect(evidence.checks?.label == "Check passed")
    for shot in evidence.screenshots {
        let data = try await source.taskResultImage(task: CompanionDemoFixtures.reviewTask, run: 38, artifact: shot.artifact)
        #expect(data.count == shot.size)
        #expect(data.prefix(8) == Data([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]))
    }
    let failed = try CompanionDemoResult.evidence(task: CompanionDemoFixtures.reviewTask, failedCheck: true)
    #expect(failed.checks?.label == "Check failed · exit 1")
    #expect(failed.checks?.lines.isEmpty == false)
    #expect(try await source.taskResult(task: CompanionDemoFixtures.doneTask, run: nil).isEmpty)
}

@Test("Screenshot pieces join in order and must match the digest every piece names")
func resultImageAssembly() async throws {
    let bytes = Data((0..<600_000).map { UInt8($0 % 251) })
    let digest = SHA256.hash(data: bytes).map { String(format: "%02x", $0) }.joined()
    func piece(_ offset: Int, digest: String = digest) -> ResultImagePiece {
        let slice = bytes[offset..<min(bytes.count, offset + ResultImageAssembler.pieceBytes)]
        return ResultImagePiece(artifact: 1, mime: "image/png", digest: digest, offset: offset, length: slice.count, total: bytes.count, data: Data(slice).base64EncodedString())
    }
    var offsets: [Int] = []
    let joined = try await ResultImageAssembler.assemble { offset in
        offsets.append(offset)
        if offsets.count == 2 { throw CompanionRPCError(code: CompanionRPCError.deadlineExceeded, message: "Late") }
        if offsets.count == 3 { throw CompanionConnectionError.closed }
        return piece(offset)
    }
    #expect(joined == bytes)
    let chunk = ResultImageAssembler.pieceBytes
    #expect(offsets == [0, chunk, chunk, chunk, 2 * chunk])
    var variants: [Bool] = []
    let full = try await ResultImageAssembler.load(thumbnail: true) { offset, small in
        variants.append(small)
        if small { throw CompanionRPCError(code: "not_found", message: "No preview") }
        return piece(offset)
    }
    #expect(full == bytes && variants == [true, false, false, false])
    let legacy = try await ResultImageAssembler.load(thumbnail: false) { offset, small in
        #expect(!small)
        return piece(offset)
    }
    #expect(legacy == bytes)
    await #expect(throws: ResultImageError.self) {
        try await ResultImageAssembler.load(thumbnail: true) { offset, small in
            #expect(small)
            return piece(offset, digest: String(repeating: "0", count: 64))
        }
    }
    await #expect(throws: ResultImageError.self) {
        try await ResultImageAssembler.assemble { offset in piece(offset, digest: String(repeating: "0", count: 64)) }
    }
    var assembler = ResultImageAssembler()
    #expect(throws: ResultImageError.self) { try assembler.add(piece(ResultImageAssembler.pieceBytes)) }
}

@Test("Pictures leave room for other reads and cancelled work never starts a transfer")
func pictureSlots() async throws {
    actor Transfers {
        var active = 0
        var peak = 0
        func enter() { active += 1; peak = max(active, peak) }
        func leave() { active -= 1 }
    }
    let reads = PictureReads(), count = Transfers()
    try await withThrowingTaskGroup(of: Void.self) { group in
        for index in 0..<20 {
            group.addTask {
                try await reads.load(opened: index == 6) {
                    await count.enter()
                    await Task.yield()
                    await count.leave()
                }
            }
        }
        try await group.waitForAll()
    }
    #expect(await count.peak <= 2)
    let stopped = Task {
        withUnsafeCurrentTask { $0?.cancel() }
        return try await reads.load { true }
    }
    await #expect(throws: CancellationError.self) { try await stopped.value }
}

@Test("The check's one line says its status once")
func checkOutputLabel() {
    func label(_ status: String, _ exit: Int?) -> String {
        ResultCheckOutput(status: status, exitCode: exit, command: nil, detail: nil, failingLine: nil, lines: [], cut: false).label
    }
    #expect(label("failed", 2) == "Check failed · exit 2")
    #expect(label("failed", nil) == "Check failed")
    #expect(label("passed", 0) == "Check passed")
    #expect(label("unavailable", nil) == "Check output unavailable")
}

@Test("The opened check row gives the exit for every check, a pass included")
func checkOutputExitLine() {
    func exitLine(_ status: String, _ exit: Int?) -> String? {
        ResultCheckOutput(status: status, exitCode: exit, command: nil, detail: nil, failingLine: nil, lines: [], cut: false).exitLine
    }
    #expect(exitLine("passed", 0) == "Exit 0")
    #expect(exitLine("failed", 1) == "Exit 1")
    #expect(exitLine("failed", nil) == nil)
    #expect(exitLine("unavailable", nil) == nil)
}

@Test("A retry that ends in another result reads its evidence again: the load key follows the task's latest result")
func resultEvidenceLoadKeyFollowsLatestRun() {
    func key(run: Int?, latest: Int?, supported: Bool = true) -> String {
        ResultEvidenceDisplay.loadKey(scope: "s", task: "t-totals", run: run, latestRun: latest, supported: supported)
    }
    // The task's current result (run nil) was replaced by a retry: 41 failed, then 42 failed too.
    #expect(key(run: nil, latest: 41) != key(run: nil, latest: 42))
    #expect(key(run: nil, latest: 41) == key(run: nil, latest: 41))
    #expect(key(run: 41, latest: 41) != key(run: 42, latest: 42))
    var selection = LinkedResultSelection.loading
    selection.resolve(run: 41, latest: 41, failed: false)
    selection.resolve(run: 41, latest: 41, failed: true)
    #expect(selection == .current)
    selection.resolve(run: 41, latest: 42, failed: false)
    #expect(selection == .current)
    for (latest, failed) in [(41, true), (42, false)] {
        var opening = LinkedResultSelection.loading
        opening.resolve(run: 41, latest: latest, failed: failed)
        #expect(opening == .historical)
    }
    // Run 0 and no run are different reads.
    #expect(key(run: 0, latest: 41) != key(run: nil, latest: 41))
    #expect(key(run: nil, latest: 41) != key(run: nil, latest: 41, supported: false))
}

@Test("A passing check's output stays openable and stands in for the review's passed line; without output the line stays")
func passedCheckStaysExpandable() throws {
    let passed = try CompanionDemoResult.evidence(task: CompanionDemoFixtures.reviewTask)
    let checks = try #require(passed.checks)
    #expect(checks.status == "passed")
    #expect(checks.command == "npm test")
    #expect(checks.exitLine == "Exit 0")
    #expect(ResultEvidenceDisplay.showsChecks(passed))
    #expect(ResultEvidenceDisplay.replacesPassedSummary(passed, passedSummary: "All 42 checks passed"))
    #expect(ResultEvidenceDisplay.checksTitle(checks, passedSummary: "All 42 checks passed") == "All 42 checks passed")
    #expect(ResultEvidenceDisplay.checksTitle(checks, passedSummary: nil) == "Check passed")
    // Not loaded yet, or an older Mac / a failed read: the plain line stays and nothing replaces it.
    #expect(!ResultEvidenceDisplay.replacesPassedSummary(nil, passedSummary: "All 42 checks passed"))
    let noChecks = TaskResultEvidence(version: 1, task: "t", run: 3, screenshots: passed.screenshots, checks: nil)
    #expect(!ResultEvidenceDisplay.showsChecks(noChecks))
    #expect(!ResultEvidenceDisplay.replacesPassedSummary(noChecks, passedSummary: "All 42 checks passed"))
    // No passed line in the review (its check failed): nothing to replace, the row still shows.
    #expect(!ResultEvidenceDisplay.replacesPassedSummary(passed, passedSummary: nil))
}

@Test("A result with screenshots and a failed check shows both: the check row with its command, exit and failing line")
func failedCheckWithScreenshotsShowsBoth() throws {
    let evidence = try JSONDecoder().decode(TaskResultEvidence.self, from: repoFixture("companion-work-result.json"))
    #expect(evidence.screenshots.count == 2)
    #expect(ResultEvidenceDisplay.showsChecks(evidence))
    let checks = try #require(evidence.checks)
    #expect(ResultEvidenceDisplay.checksTitle(checks, passedSummary: nil) == "Check failed · exit 1")
    #expect(checks.command == "npm test")
    #expect(checks.exitCode == 1)
    #expect(checks.exitLine == "Exit 1")
    #expect(checks.lines.contains { $0.line == checks.failingLine })
}

// MARK: - Diff review drafts on disk

private func draftStore(_ tombstones: CompanionPairingTombstones = CompanionPairingTombstones()) -> CompanionDiffDraftStore {
    CompanionDiffDraftStore(directory: FileManager.default.temporaryDirectory.appendingPathComponent("review-tests-\(UUID().uuidString)", isDirectory: true), tombstones: tombstones)
}

private func sampleEntry(_ note: String = "Round half up here, not down", at seconds: Double = 10) -> DiffDraftEntry {
    DiffDraftEntry(
        comments: [DiffDraftComment(key: DiffLineKey(path: "src/totals.ts", side: "new", line: 42), note: note, quote: "  return Math.floor(total * 100) / 100;")],
        note: "Close; one rounding fix.",
        savedAt: Date(timeIntervalSince1970: seconds)
    )
}

@Test("A line comment saved by one store is there for a fresh one (the app restarted), per task and run")
func diffDraftSurvivesRestart() throws {
    let tombstones = CompanionPairingTombstones()
    let first = draftStore(tombstones)
    let pending = TaskReviseRequest(task: "t-totals", run: 7, source: "digest", comments: [ReviseComment(path: "src/totals.ts", line: 42, side: "new", note: "Round half up here, not down")],
                                    note: nil, idempotencyKey: "key-1")
    var entry = sampleEntry()
    entry.pending = pending
    entry.filledIn = true
    try first.update(machineId: "m", deviceId: "d", task: "t-totals", run: 7, entry: entry)

    let restarted = CompanionDiffDraftStore(directory: first.directory, tombstones: tombstones)
    let loaded = try #require(restarted.entry(machineId: "m", deviceId: "d", task: "t-totals", run: 7))
    #expect(loaded == entry)
    #expect(loaded.pending?.idempotencyKey == "key-1")
    // Another run of the same task, and another task, have none.
    #expect(restarted.entry(machineId: "m", deviceId: "d", task: "t-totals", run: 8) == nil)
    #expect(restarted.entry(machineId: "m", deviceId: "d", task: "t-other", run: 7) == nil)
    // Sent (an empty entry): gone, and the file with it.
    try restarted.update(machineId: "m", deviceId: "d", task: "t-totals", run: 7, entry: DiffDraftEntry(savedAt: Date()))
    #expect(restarted.entry(machineId: "m", deviceId: "d", task: "t-totals", run: 7) == nil)
    #expect((try? FileManager.default.contentsOfDirectory(atPath: first.directory.path))?.isEmpty ?? true)
}

@Test("Drafts belong to one pairing: another Mac reads none, and forgetting a pairing deletes only its drafts for good")
@MainActor func diffDraftsPerPairing() throws {
    let store = draftStore()
    var book = store.load(machineId: "m-a", deviceId: "d-a")
    let live = AnswerDraftID(task: "t-1", run: 1, kind: .live, id: 7, digest: "first")
    let decision = AnswerDraftID(task: "t-1", run: 1, kind: .decision, id: 7)
    let another = AnswerDraftID(task: "t-1", run: 2, kind: .live, id: 7, digest: "first")
    let message = AnswerDraftID(task: "t-1", run: 2, kind: .message, id: 0)
    book.answers = [live: "Keep it.", decision: "Review the diff.", another: "Check permissions.", message: "Make it 60."]
    try store.save(book)
    #expect(store.load(machineId: "m-a", deviceId: "d-a").answers == book.answers)
    #expect(store.load(machineId: "m-b", deviceId: "d-b").answers == nil)
    try store.update(machineId: "m-a", deviceId: "d-a", task: "t-1", run: 1, entry: sampleEntry("for A only"))
    try store.update(machineId: "m-b", deviceId: "d-b", task: "t-1", run: 1, entry: sampleEntry("for B only"))
    #expect(store.entry(machineId: "m-a", deviceId: "d-a", task: "t-1", run: 1)?.comments.first?.note == "for A only")
    #expect(store.entry(machineId: "m-a", deviceId: "d-b", task: "t-1", run: 1) == nil)
    #expect(store.load(machineId: "m-a", deviceId: "d-a").answers == book.answers)
    let writer = CompanionDiffDraftWriter(store: store)
    for id in [message, live, decision] {
        let key = id == message ? "ghp_" + String(repeating: "fixture42", count: 4) : "/secret TEST_KEY example"
        for text in [key, "example"] {
            try writer.saveAnswer(text, for: id, machineId: "m-a", deviceId: "d-a")
            #expect(try writer.answers(machineId: "m-a", deviceId: "d-a")[id] == text)
            #expect(store.load(machineId: "m-a", deviceId: "d-a").answers?[id] == nil)
            writer.releaseSavedBooks()
        }
        try writer.saveAnswer("", for: id, machineId: "m-a", deviceId: "d-a")
        try writer.saveAnswer("Send this", for: id, machineId: "m-a", deviceId: "d-a")
        #expect(store.load(machineId: "m-a", deviceId: "d-a").answers?[id] == "Send this")
    }
    store.delete(machineId: "m-a", deviceId: "d-a")
    #expect(store.load(machineId: "m-a", deviceId: "d-a").answers == nil)
    #expect(store.entry(machineId: "m-a", deviceId: "d-a", task: "t-1", run: 1) == nil)
    #expect(store.entry(machineId: "m-b", deviceId: "d-b", task: "t-1", run: 1)?.comments.first?.note == "for B only")
    // A save that lands after the pairing was forgotten never brings its drafts back.
    try store.update(machineId: "m-a", deviceId: "d-a", task: "t-1", run: 1, entry: sampleEntry("late"))
    #expect(store.entry(machineId: "m-a", deviceId: "d-a", task: "t-1", run: 1) == nil)
    store.deleteAll()
    #expect(store.entry(machineId: "m-b", deviceId: "d-b", task: "t-1", run: 1) == nil)
}

@Test("A pairing keeps drafts for at most maxEntries results, the most recently saved")
func diffDraftsAreCapped() {
    var book = CompanionDiffDraftBook(machineId: "m", deviceId: "d")
    for index in 0..<(CompanionDiffDraftBook.maxEntries + 3) {
        book.set(sampleEntry(at: Double(index)), task: "t-\(index)", run: 1)
    }
    #expect(book.entries.count == CompanionDiffDraftBook.maxEntries)
    #expect(book.entry(task: "t-0", run: 1) == nil)
    #expect(book.entry(task: "t-\(CompanionDiffDraftBook.maxEntries + 2)", run: 1) != nil)
}

@Test("Draft edits write through across open reviews and retry a failed save without overwriting another result")
@MainActor
func reviewWriteThrough() throws {
    let store = draftStore()
    let writer = CompanionDiffDraftWriter(store: store)
    let directory = store.directory
    let backup = directory.deletingLastPathComponent().appendingPathComponent("review-backup-\(UUID().uuidString)", isDirectory: true)
    defer {
        try? FileManager.default.removeItem(at: directory)
        try? FileManager.default.removeItem(at: backup)
    }
    let a = sampleEntry("First review", at: 1)
    var b = sampleEntry("Second review", at: 2)
    b.pending = TaskReviseRequest(task: "t", run: 2, source: "digest", comments: [], note: b.note, idempotencyKey: "retry")
    try writer.update(machineId: "m", deviceId: "d", task: "t", run: 1, entry: a)
    #expect(store.entry(machineId: "m", deviceId: "d", task: "t", run: 1) == a)

    // Make the directory unavailable without relying on file permissions or a device lock.
    try FileManager.default.moveItem(at: directory, to: backup)
    let blocked = URL(fileURLWithPath: directory.path, isDirectory: false)
    try Data([1]).write(to: blocked)
    #expect(throws: (any Error).self) {
        try writer.update(machineId: "m", deviceId: "d", task: "t", run: 2, entry: b)
    }
    writer.releaseSavedBooks()
    #expect(try writer.entry(machineId: "m", deviceId: "d", task: "t", run: 2) == b)
    try FileManager.default.removeItem(at: blocked)
    try FileManager.default.moveItem(at: backup, to: directory)
    writer.flushAll()
    #expect(store.entry(machineId: "m", deviceId: "d", task: "t", run: 1) == a)
    #expect(store.entry(machineId: "m", deviceId: "d", task: "t", run: 2) == b)

    try writer.update(machineId: "m", deviceId: "other", task: "t", run: 1, entry: b)
    writer.forget(machineId: "m", deviceId: "d")
    #expect(throws: CompanionMacRoutingError.notActive) {
        try writer.update(machineId: "m", deviceId: "d", task: "t", run: 1, entry: a)
    }
    #expect(store.entry(machineId: "m", deviceId: "d", task: "t", run: 1) == nil)
    #expect(store.entry(machineId: "m", deviceId: "other", task: "t", run: 1) == b)

    let file = directory.appendingPathComponent(CompanionDiffDraftStore.fileName(machineId: "m", deviceId: "other"))
    let corrupt = Data("unreadable".utf8)
    try corrupt.write(to: file)
    writer.releaseSavedBooks()
    #expect(throws: (any Error).self) {
        try writer.update(machineId: "m", deviceId: "other", task: "t", run: 2, entry: a)
    }
    #expect(try Data(contentsOf: file) == corrupt)
}

@Test("A sleeping Mac releases the picture slot and backgrounding stops the next attempt")
func offlinePictures() async throws {
    var calls = 0
    do {
        let _: Data = try await ResultImageAssembler.assemble { _ in
            try PictureReads.checkForeground(true)
            calls += 1
            throw PictureReads.Offline()
        }
    } catch is PictureReads.Offline {}
    #expect(calls == 4)
    do {
        let _: Data = try await ResultImageAssembler.assemble { _ in
            try PictureReads.checkForeground(calls == 4)
            calls += 1
            throw PictureReads.Offline()
        }
    } catch is CancellationError {}
    #expect(calls == 5)
}

@Test("An older Mac's newest duplicate cannot hide a decision or the highest severity")
func resultDecisions() {
    func row(_ id: Int, _ state: String, _ severity: String, _ summary: String = "Check totals") -> StepFinding {
        StepFinding(id: id, source: "person", from: "Review", severity: severity, summary: summary, state: state)
    }
    let groups = FindingGroup.groups([row(4, "open", "LOW", "Check dates"), row(3, "open", "low"),
                                      row(2, "with-person", "MEDIUM"), row(1, "open", "HIGH")])
    #expect(groups.count == 2)
    #expect(groups.first?.representative.id == 2)
    #expect(groups.first?.count == 3 && groups.first?.severity == "HIGH")
    #expect(FindingGroup.groups([row(3, "open", "LOW"), row(1, "open", "HIGH")]).first?.id == 1)
    #expect(ResultAsk.requiresPasskeySetup("fix"))
    #expect(!ResultAsk.requiresPasskeySetup("wait"))
}
