import Foundation
import Observation
import SwiftUI
import ToolrollCompanionCore
import struct ToolrollShared.FeedbackNote

/// Opens a route on the navigation stack that shows the current screen (set by the Work tab; elsewhere it does nothing).
private struct OpenRouteKey: EnvironmentKey {
    static let defaultValue: @MainActor (Route) -> Void = { _ in }
}

private struct ReplaceTaskRouteKey: EnvironmentKey {
    static let defaultValue: @MainActor (String) -> Void = { _ in }
}

extension EnvironmentValues {
    var openRoute: @MainActor (Route) -> Void {
        get { self[OpenRouteKey.self] }
        set { self[OpenRouteKey.self] = newValue }
    }

    var replaceTaskRoute: @MainActor (String) -> Void {
        get { self[ReplaceTaskRouteKey.self] }
        set { self[ReplaceTaskRouteKey.self] = newValue }
    }
}

/// How a failed write reads: maybe it reached the Mac (retry the same tap with the same key), or the Mac said no
/// (final for that key; nothing was written).
enum WorkWriteVerdict: Equatable {
    case ambiguous
    case refused(String)

    static func of(_ error: Error) -> WorkWriteVerdict {
        guard let rpc = error as? CompanionRPCError else { return .ambiguous }
        switch rpc.code {
        case CompanionRPCError.deadlineExceeded, CompanionRPCError.invalidResponse, "handler_error", "memory_limit", "outcome_unknown":
            return .ambiguous
        case "idempotency_key_conflict":
            return .refused("This was already sent with different details. Check For you, then try again.")
        default:
            return .refused(rpc.message.isEmpty ? "Your Mac didn't take this." : rpc.message)
        }
    }
}

/// One result's review on this phone: its files as they arrive part by part, the unchanged lines read on request, and
/// the comments drafted on its lines. Drafts are kept on this phone per pairing, task and run (CompanionDiffDraftStore,
/// as the Lead tab keeps its drafts), so they survive iOS closing the app; they go to the Mac only on a tap.
@MainActor
@Observable
final class DiffReview {
    struct FileState {
        var assembly = DiffFileAssembly()
        var request: UUID?
        var loading: Bool { request != nil }
        var failure: String?
        /// Unchanged lines read for this file (new line → text) and the file's length when a read said it.
        var known: [Int: String] = [:]
        var length: Int?
        var unfolded: Set<String> = []
        var gapLoading: Set<String> = []
        var gapProblem: String?
        /// Why the lines between changes can't be read for this file (then gaps show their count only).
        var contextProblem: String?
        var content: DiffReviewLayout.Input?
        var prepared: DiffReviewLayout.Prepared?

        mutating func updateContent() {
            guard let body = assembly.body else { return }
            content = .init(body: body, complete: assembly.complete, unfolded: unfolded, known: known, length: length)
        }
    }

    struct Draft: Equatable, Identifiable {
        let key: DiffLineKey
        var note: String
        /// The line's text, shown with the comment.
        let quote: String
        var id: DiffLineKey { key }
    }

    /// Where one pairing's drafts are kept (nil: memory only, as in the demo).
    struct DraftsFile {
        let writer: CompanionDiffDraftWriter
        let machineId: String
        let deviceId: String
    }

    let task: String
    let run: Int
    private(set) var files: [Int: FileState] = [:]
    @ObservationIgnored private var unfolded: [Int: Set<String>] = [:]
    @ObservationIgnored private var visible: [UUID: Int] = [:]
    private let cacheID = UUID()
    private struct Slot: Hashable {
        let review: UUID
        let file: Int
    }
    private struct Owner {
        weak var review: DiffReview?
    }
    private static var owners: [Slot: Owner] = [:]
    private static var budget = ByteBudget<Slot>(limit: 24 * 1024 * 1024)

    func showing(_ file: Int?, owner: UUID) {
        visible[owner] = file
        if let file { Self.budget.touch(Slot(review: cacheID, file: file)) }
        Self.trim()
    }

    static func trim(pressure: Bool = false) {
        var pins = Set<Slot>()
        for (slot, owner) in owners {
            guard let review = owner.review, !review.retired else {
                budget.record(slot, cost: 0)
                owners[slot] = nil
                continue
            }
            if review.visible.values.contains(slot.file) || review.files[slot.file]?.loading == true ||
                review.files[slot.file]?.gapLoading.isEmpty == false {
                pins.insert(slot)
            }
        }
        for slot in budget.trim(pinned: pins, pressure: pressure) {
            guard let review = owners.removeValue(forKey: slot)?.review else { continue }
            review.preparing.removeValue(forKey: slot.file)?.cancel()
            review.files[slot.file] = nil
        }
    }

    private func account(_ file: Int) {
        guard let state = files[file], !state.loading, state.gapLoading.isEmpty else { return }
        var bytes = state.known.values.reduce(256) { $0 + 96 + $1.utf8.count }
        for hunk in state.assembly.body?.hunks ?? [] {
            bytes += hunk.header.utf8.count + hunk.lines.reduce(0) { $0 + 128 + $1.text.utf8.count }
        }
        bytes += (state.prepared?.rows.count ?? 0) * MemoryLayout<DiffRow>.stride
        let slot = Slot(review: cacheID, file: file)
        Self.owners[slot] = Owner(review: self)
        Self.budget.record(slot, cost: bytes)
        Self.trim()
    }
    private(set) var drafts: [Draft] = []
    private(set) var overallNote = "" {
        didSet {
            guard overallNote != oldValue, !restoring else { return }
            if overallNote.isEmpty { filledIn = false }
            sendProblem = nil
            save()
        }
    }
    /// The app put text of its own in the note, so it isn't only the person's words, however much of it they change.
    @ObservationIgnored private var filledIn = false
    @ObservationIgnored private var restoring = true
    @ObservationIgnored private var retired = false
    private(set) var sending = false
    private(set) var sendProblem: String?
    private static let saveFailure = "Couldn’t save your draft on this iPhone. Try again."
    /// The last send whose outcome isn't known: an unchanged retry reuses its key (kept on disk with the drafts, so a
    /// retry after a restart can't file a second revision).
    @ObservationIgnored private var pending: TaskReviseRequest?
    @ObservationIgnored private var preparing: [Int: Task<Void, Never>] = [:]

    /// The Mac (pairing) this review belongs to: every read and the send back go there only.
    @ObservationIgnored private let scope: String?
    @ObservationIgnored private let file: DraftsFile?
    @ObservationIgnored private let now: () -> Date

    convenience init(preview: ResultDiffFileBody) {
        self.init(task: "", run: 0, scope: nil, file: nil)
        let value = ResultDiffFile(task: task, run: run, file: preview, linesTruncated: false)
        change(preview.file) {
            $0.assembly.add(ResultDiffFilePart(whole: value))
            $0.updateContent()
        }
    }

    init(task: String, run: Int, scope: String?, file: DraftsFile?, now: @escaping () -> Date = { .now }) {
        self.now = now
        self.task = task
        self.run = run
        self.scope = scope
        self.file = file
        defer { restoring = false }
        guard let file else { return }
        do {
            if let saved = try file.writer.entry(machineId: file.machineId, deviceId: file.deviceId, task: task, run: run) {
                drafts = saved.comments.map { Draft(key: $0.key, note: $0.note, quote: $0.quote) }
                overallNote = saved.note
                // An older app didn't say whether it had put something in.
                filledIn = saved.filledIn ?? !saved.note.isEmpty
                pending = saved.pending
            }
        } catch {
            sendProblem = "Couldn’t load your draft. Reopen this review."
            retired = true
        }
    }

    func retire() {
        retired = true
        for task in preparing.values { task.cancel() }
        preparing.removeAll()
        files.removeAll()
        Self.trim()
    }
    var isRetired: Bool { retired }
    var isVisible: Bool { !visible.isEmpty }

    @discardableResult
    private func save() -> Bool {
        guard !retired else { return false }
        guard let file else { return true }
        let entry = DiffDraftEntry(comments: drafts.map { DiffDraftComment(key: $0.key, note: $0.note, quote: $0.quote) },
                                   note: overallNote, pending: pending, savedAt: now(), filledIn: filledIn)
        do {
            try file.writer.update(machineId: file.machineId, deviceId: file.deviceId, task: task, run: run, entry: entry)
            if sendProblem == Self.saveFailure { sendProblem = nil }
            return true
        } catch {
            sendProblem = Self.saveFailure
            return false
        }
    }

    func state(_ file: Int) -> FileState { files[file] ?? FileState() }

    func rows(_ file: Int) -> [DiffRow] { state(file).prepared?.rows ?? [] }

    private func change(_ file: Int, _ body: (inout FileState) -> Void) {
        var state = files[file] ?? FileState()
        if files[file] == nil { state.unfolded = unfolded[file] ?? [] }
        let prior = state.content?.id
        body(&state)
        files[file] = state
        if unfolded[file] != state.unfolded { unfolded[file] = state.unfolded.isEmpty ? nil : state.unfolded }
        account(file)
        guard files[file] != nil, state.content?.id != prior, preparing[file] == nil else { return }
        preparing[file] = Task { [weak self] in
            var previous = state.prepared
            while let input = self?.files[file]?.content, !Task.isCancelled {
                let prepared = await input.prepare(reusing: previous)
                guard let self, !self.retired, !Task.isCancelled else { return }
                guard self.files[file]?.content?.id == prepared.revision else {
                    previous = prepared
                    continue
                }
                self.files[file]?.prepared = prepared
                self.preparing[file] = nil
                self.account(file)
                return
            }
        }
    }

    func waitForRows(_ file: Int) async { await preparing[file]?.value }

    // MARK: Reading

    /// Reads the file's parts in order until it is whole (each part fits the Mac's frame limit). Stops when cancelled.
    func load(_ route: DiffRoute, app: CompanionAppState) async {
        let file = route.file, request = UUID()
        guard !retired, !Task.isCancelled, scope == app.chatScope, route.task == task, route.run == run,
              route.isLiveRun || !state(file).assembly.complete else { return }
        let taskID = task, runID = run, pairing = scope
        let session = app.canvasSession
        func current() -> Bool {
            !retired && !Task.isCancelled && state(file).request == request && scope == app.chatScope && session == app.canvasSession
        }
        change(file) { $0.request = request; $0.failure = nil }
        defer { if state(file).request == request { change(file) { $0.request = nil } } }
        // Never resume half of a moving file. Keep the last complete read until its replacement is ready.
        var assembly = route.isLiveRun ? DiffFileAssembly() : state(file).assembly
        do {
            while let part = assembly.nextPart, current() {
                let next = try await app.chatFetch(scope: pairing) { source in
                    if route.isLiveRun { return try await source.liveRunDiffFilePart(runId: runID, file: file, part: part) }
                    return try await source.taskDiffFilePart(task: taskID, run: runID, file: file, part: part)
                }
                guard current() else { return }
                guard next.run == run, next.file.file == file, next.file.path == route.path,
                      !route.isLiveRun || next.task == task else {
                    change(file) { $0.failure = "The file changed. Reopen Changes." }
                    return
                }
                assembly.add(next)
                guard assembly.received == part + 1 else {
                    change(file) { $0.failure = "The file changed while loading. Try again." }
                    return
                }
                if !route.isLiveRun {
                    change(file) {
                        $0.assembly = assembly
                        $0.updateContent()
                    }
                }
            }
            if route.isLiveRun, current(), assembly.complete, assembly != state(file).assembly {
                change(file) { state in
                    state = FileState()
                    state.assembly = assembly
                    state.updateContent()
                }
            }
        } catch {
            if current(), !(error is CancellationError) { change(file) { $0.failure = loadFailureMessage(error) } }
        }
    }

    func unfold(_ id: String, file: Int) {
        change(file) {
            if $0.unfolded.insert(id).inserted { $0.updateContent() }
        }
    }

    func expand(_ gap: DiffGap, file: Int, app: CompanionAppState, liveRun: Bool = false) async {
        let original = state(file).assembly, session = app.canvasSession
        guard !retired, !Task.isCancelled, !state(file).gapLoading.contains(gap.id), scope == app.chatScope else { return }
        func current() -> Bool {
            !retired && scope == app.chatScope && session == app.canvasSession && (!liveRun || state(file).assembly == original)
        }
        change(file) { $0.gapLoading.insert(gap.id); $0.gapProblem = nil }
        let taskID = task, runID = run, pairing = scope
        do {
            let read = try await app.chatFetch(scope: pairing) {
                if liveRun {
                    return try await $0.liveRunDiffContext(runId: runID, file: file, from: gap.from, count: gap.count)
                }
                return try await $0.taskDiffContext(task: taskID, run: runID, file: file, from: gap.from, count: gap.count)
            }
            guard current() else { return }
            change(file) { state in
                state.gapLoading.remove(gap.id)
                guard read.run == run, read.from == gap.from, read.file == file,
                      !liveRun || (read.task == task && read.snapshot == original.snapshot) else {
                    if liveRun { state.failure = "The file changed. Load it again." }
                    else { state.gapProblem = "Couldn’t check these lines. Try again." }
                    return
                }
                guard read.lines.count <= gap.count, read.lines.enumerated().allSatisfy({ $0.element.line == gap.from + $0.offset }) else {
                    state.gapProblem = "Couldn’t check these lines. Try again."
                    return
                }
                let previousLength = state.length
                for line in read.lines { state.known[line.line] = line.text }
                if let count = read.lineCount { state.length = count }
                // Nothing below the last change: the file ends there.
                if read.lines.isEmpty, read.lineCount == nil, read.problem == nil, gap.newRange == nil { state.length = max(gap.from - 1, 0) }
                if !read.lines.isEmpty || state.length != previousLength { state.updateContent() }
                // The Mac can't read this file's other lines (no saved commit, not text): the gaps stay as counts.
                if read.problem != nil { state.contextProblem = read.problem }
            }
        } catch let error as CompanionRPCError where error.code == CompanionRPCError.unsupported {
            guard current() else { return }
            change(file) {
                $0.gapLoading.remove(gap.id)
                $0.contextProblem = error.message.isEmpty ? loadFailureMessage(error) : error.message
            }
        } catch {
            guard current() else { return }
            change(file) { $0.gapLoading.remove(gap.id); $0.gapProblem = loadFailureMessage(error) }
        }
    }

    // MARK: Comments

    func draft(for key: DiffLineKey) -> Draft? { drafts.first { $0.key == key } }

    var commentCount: Int { drafts.count }
    var atCommentLimit: Bool { drafts.count >= WorkLimits.comments }
    func canAddComment(for key: DiffLineKey) -> Bool { draft(for: key) != nil || !atCommentLimit }
    var feedback: FeedbackNote { FeedbackNote(overallNote) }
    var hasLongComment: Bool { drafts.contains { FeedbackNote($0.note).tooLong } }
    var hasSomethingToSend: Bool { !drafts.isEmpty || !feedback.text.isEmpty }
    var canSend: Bool { hasSomethingToSend && !feedback.tooLong && !hasLongComment }

    @discardableResult
    func setComment(_ note: String, for key: DiffLineKey, quote: String) -> Bool {
        let trimmed = FeedbackNote(note).text
        guard !retired, !sending, trimmed.utf16.count <= WorkLimits.noteChars else { return false }
        if let index = drafts.firstIndex(where: { $0.key == key }) {
            if trimmed.isEmpty { drafts.remove(at: index) } else { drafts[index].note = trimmed }
        } else if !trimmed.isEmpty {
            guard drafts.count < WorkLimits.comments else { return false }
            drafts.append(Draft(key: key, note: trimmed, quote: quote))
        }
        sendProblem = nil
        save()
        return true
    }

    /// What the person types in the note's own field.
    func type(_ note: String) { overallNote = note }

    /// Adds words the person typed in another of this app's fields.
    func addTyped(_ words: String) {
        overallNote = [overallNote, words].filter { !$0.isEmpty }.joined(separator: "\n\n")
    }

    /// Puts words that aren't the person's, the app's own or a reviewer's, before what they wrote.
    func fillIn(_ words: String) {
        guard !words.isEmpty, !overallNote.contains(words) else { return }
        filledIn = true
        overallNote = [words, overallNote].filter { !$0.isEmpty }.joined(separator: "\n\n")
    }

    func removeComment(_ key: DiffLineKey) {
        guard !retired, !sending else { return }
        drafts.removeAll { $0.key == key }
        sendProblem = nil
        save()
    }

    /// Sends the comments back as one revision; the revision's task on success. A send that may have reached the Mac
    /// keeps its key, so tapping again with the same words can't file a second revision.
    func sendBack(source: String, app: CompanionAppState, decision: FindingPin? = nil) async -> TaskReviseResult? {
        guard !retired, !sending, canSend, scope == app.chatScope else { return nil }
        let session = app.canvasSession
        let note = feedback.text
        guard note.utf16.count <= WorkLimits.noteChars, drafts.count <= WorkLimits.comments else { return nil }
        let ordered = drafts.sorted { ($0.key.path, $0.key.line, $0.key.side) < ($1.key.path, $1.key.line, $1.key.side) }
        var request = TaskReviseRequest(task: task, run: run, source: source,
                                        comments: ordered.map { ReviseComment(path: $0.key.path, line: $0.key.line, side: $0.key.side, note: $0.note) },
                                        note: note.isEmpty ? nil : note, idempotencyKey: UUID().uuidString.lowercased(), decision: decision)
        if app.readsConversations { request = request.typedHere(filledIn: filledIn) }
        if let pending, pending.sameAsk(request) { request = pending }
        // A switch or interruption can happen after the Mac accepts the request but before it replies.
        pending = request
        guard save() else { return nil }
        let submittedDrafts = drafts, submittedNote = overallNote
        sending = true
        sendProblem = nil
        defer { sending = false }
        do {
            let sent = request, scope = scope
            let result = try await app.withWorkProof {
                guard !self.retired, session == app.canvasSession else { throw CancellationError() }
                return try await app.chatFetch(scope: scope) { try await $0.reviseTask(sent) }
            }
            guard !retired, scope == app.chatScope, session == app.canvasSession else { return nil }
            pending = nil
            if drafts == submittedDrafts, overallNote == submittedNote {
                drafts = []
                if !overallNote.isEmpty {
                    overallNote = ""
                    return result
                }
            }
            save()
            return result
        } catch {
            guard !retired, scope == app.chatScope, session == app.canvasSession else { return nil }
            switch WorkWriteVerdict.of(error) {
            case .ambiguous:
                pending = request
                sendProblem = "Your Mac didn't confirm it got this. Tap Send back again: it won't be sent twice."
            case .refused(let reason):
                pending = nil
                sendProblem = reason
            }
            save()
            return nil
        }
    }
}

/// The reviews open in this app session, one per pairing and result (comments survive moving between files and back).
/// Their drafts are on disk too: a review made again (after a restart, or back on this Mac) starts from them.
@MainActor
final class DiffReviews {
    static let shared = DiffReviews()
    private var reviews: [String: DiffReview] = [:]
    let writer = CompanionDiffDraftWriter(store: .standard())

    func review(task: String, run: Int, app: CompanionAppState) -> DiffReview {
        let scope = app.chatScope
        let key = "\(scope ?? "-")\u{0}\(task)#\(run)"
        if let found = reviews[key], !found.isRetired { return found }
        // The demo (and a DEBUG frozen state) keeps drafts in memory only, as its Lead tab does; a pairing keeps its own file.
        let file = app.usesDemoData ? nil : app.pairedRecord.map { DiffReview.DraftsFile(writer: writer, machineId: $0.machineId, deviceId: $0.deviceId) }
        let made = DiffReview(task: task, run: run, scope: scope, file: file)
        if reviews.count > 12 { reviews = reviews.filter { $0.value.isVisible || $0.value.hasSomethingToSend || $0.value.sending } }
        reviews[key] = made
        return made
    }

    /// Forgets the reviews held in memory (another Mac, or the pairing was refused). Drafts on disk stay with their
    /// pairing until it is forgotten (CompanionAppState.dropData deletes them).
    func clear() {
        reviews.values.forEach { $0.retire() }
        reviews.removeAll()
        writer.releaseSavedBooks()
    }

    func flush() { writer.flushAll() }

    func discard(machineId: String, deviceId: String) {
        let prefix = CompanionPairingTombstones.key(machineId: machineId, deviceId: deviceId) + "\u{0}"
        for (key, review) in reviews where key.hasPrefix(prefix) {
            review.retire()
            reviews[key] = nil
        }
        writer.forget(machineId: machineId, deviceId: deviceId)
    }
}
