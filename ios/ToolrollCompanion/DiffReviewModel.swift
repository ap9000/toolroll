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
        var loading = false
        var failure: String?
        /// Unchanged lines read for this file (new line → text) and the file's length when a read said it.
        var known: [Int: String] = [:]
        var length: Int?
        var unfolded: Set<String> = []
        var gapLoading: Set<String> = []
        var gapProblem: String?
        /// Why the lines between changes can't be read for this file (then gaps show their count only).
        var contextProblem: String?
        /// Bumped on every change, so the drawn rows are rebuilt only when something changed.
        var version = 0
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
        let store: CompanionDiffDraftStore
        let machineId: String
        let deviceId: String
    }

    let task: String
    let run: Int
    private(set) var files: [Int: FileState] = [:]
    private(set) var drafts: [Draft] = []
    var overallNote = "" {
        didSet { if overallNote != oldValue { sendProblem = nil; save() } }
    }
    private(set) var sending = false
    private(set) var sendProblem: String?
    /// The last send whose outcome isn't known: an unchanged retry reuses its key (kept on disk with the drafts, so a
    /// retry after a restart can't file a second revision).
    @ObservationIgnored private var pending: TaskReviseRequest?
    @ObservationIgnored private var rowCache: [Int: (version: Int, rows: [DiffRow])] = [:]

    /// The Mac (pairing) this review belongs to: every read and the send back go there only.
    @ObservationIgnored private let scope: String?
    @ObservationIgnored private let file: DraftsFile?

    private func bound(_ app: CompanionAppState) -> String? { scope }

    convenience init(preview: ResultDiffFileBody) {
        self.init(task: "", run: 0, scope: nil, file: nil)
        let value = ResultDiffFile(task: task, run: run, file: preview, linesTruncated: false)
        change(preview.file) { $0.assembly.add(ResultDiffFilePart(whole: value)) }
    }

    init(task: String, run: Int, scope: String?, file: DraftsFile?) {
        self.task = task
        self.run = run
        self.scope = scope
        self.file = file
        if let file, let saved = file.store.entry(machineId: file.machineId, deviceId: file.deviceId, task: task, run: run) {
            drafts = saved.comments.map { Draft(key: $0.key, note: $0.note, quote: $0.quote) }
            overallNote = saved.note
            pending = saved.pending
        }
    }

    /// Writes this result's drafts to its pairing's file (an empty review removes them).
    private func save() {
        guard let file else { return }
        let entry = DiffDraftEntry(comments: drafts.map { DiffDraftComment(key: $0.key, note: $0.note, quote: $0.quote) },
                                   note: overallNote, pending: pending, savedAt: Date())
        try? file.store.update(machineId: file.machineId, deviceId: file.deviceId, task: task, run: run, entry: entry)
    }

    func state(_ file: Int) -> FileState { files[file] ?? FileState() }

    func rows(_ file: Int) -> [DiffRow] {
        let state = state(file)
        guard let body = state.assembly.body else { return [] }
        if let cached = rowCache[file], cached.version == state.version { return cached.rows }
        let rows = DiffReviewLayout.rows(body: body, complete: state.assembly.complete, unfolded: state.unfolded, known: state.known, length: state.length)
        rowCache[file] = (state.version, rows)
        return rows
    }

    private func change(_ file: Int, _ body: (inout FileState) -> Void) {
        var state = files[file] ?? FileState()
        body(&state)
        state.version += 1
        files[file] = state
    }

    // MARK: Reading

    /// Reads the file's parts in order until it is whole (each part fits the Mac's frame limit). Stops when cancelled.
    func load(file: Int, app: CompanionAppState, liveRun: Bool = false) async {
        guard !state(file).loading else { return }
        change(file) { $0.loading = true; $0.failure = nil }
        defer { change(file) { $0.loading = false } }
        let task = task, run = run, scope = bound(app)
        if liveRun {
            do {
                let liveFile = try await app.chatFetch(scope: scope) { try await $0.liveRunDiffFile(runId: run, file: file) }
                change(file) { state in
                    state.assembly = DiffFileAssembly()
                    state.assembly.add(ResultDiffFilePart(whole: liveFile.asResultDiffFile))
                }
            } catch {
                if !(error is CancellationError) { change(file) { $0.failure = loadFailureMessage(error) } }
            }
            return
        }
        while let part = state(file).assembly.nextPart, !Task.isCancelled {
            do {
                let next = try await app.chatFetch(scope: scope) { try await $0.taskDiffFilePart(task: task, run: run, file: file, part: part) }
                change(file) { $0.assembly.add(next) }
            } catch {
                if !(error is CancellationError) { change(file) { $0.failure = loadFailureMessage(error) } }
                return
            }
        }
    }

    func retry(file: Int, app: CompanionAppState, liveRun: Bool = false) async {
        change(file) { $0.failure = nil }
        await load(file: file, app: app, liveRun: liveRun)
    }

    func unfold(_ id: String, file: Int) {
        change(file) { $0.unfolded.insert(id) }
    }

    /// Reads the unchanged lines a gap holds (at most 100 at a time, nearest the change), at the result's own commit.
    func expand(_ gap: DiffGap, file: Int, app: CompanionAppState) async {
        guard !state(file).gapLoading.contains(gap.id) else { return }
        change(file) { $0.gapLoading.insert(gap.id); $0.gapProblem = nil }
        let task = task, run = run, scope = bound(app)
        do {
            let read = try await app.chatFetch(scope: scope) { try await $0.taskDiffContext(task: task, run: run, file: file, from: gap.from, count: gap.count) }
            change(file) { state in
                state.gapLoading.remove(gap.id)
                for line in read.lines { state.known[line.line] = line.text }
                if let count = read.lineCount { state.length = count }
                // Nothing below the last change: the file ends there.
                if read.lines.isEmpty, read.lineCount == nil, read.problem == nil, gap.newRange == nil { state.length = max(gap.from - 1, 0) }
                // The Mac can't read this file's other lines (no saved commit, not text): the gaps stay as counts.
                if read.problem != nil { state.contextProblem = read.problem }
            }
        } catch {
            change(file) { $0.gapLoading.remove(gap.id); $0.gapProblem = loadFailureMessage(error) }
        }
    }

    // MARK: Comments

    func draft(for key: DiffLineKey) -> Draft? { drafts.first { $0.key == key } }

    var commentCount: Int { drafts.count }
    var feedback: FeedbackNote { FeedbackNote(overallNote) }
    var hasLongComment: Bool { drafts.contains { FeedbackNote($0.note).tooLong } }
    var hasSomethingToSend: Bool { !drafts.isEmpty || !feedback.text.isEmpty }
    var canSend: Bool { hasSomethingToSend && !feedback.tooLong && !hasLongComment }

    func setComment(_ note: String, for key: DiffLineKey, quote: String) {
        let trimmed = FeedbackNote(note).text
        if let index = drafts.firstIndex(where: { $0.key == key }) {
            if trimmed.isEmpty { drafts.remove(at: index) } else { drafts[index].note = trimmed }
        } else if !trimmed.isEmpty, drafts.count < WorkLimits.comments {
            drafts.append(Draft(key: key, note: trimmed, quote: quote))
        }
        sendProblem = nil
        save()
    }

    func removeComment(_ key: DiffLineKey) {
        drafts.removeAll { $0.key == key }
        sendProblem = nil
        save()
    }

    /// Sends the comments back as one revision; the revision's task on success. A send that may have reached the Mac
    /// keeps its key, so tapping again with the same words can't file a second revision.
    func sendBack(source: String, app: CompanionAppState, decision: FindingPin? = nil) async -> TaskReviseResult? {
        guard !sending, canSend else { return nil }
        let note = feedback.text
        let ordered = drafts.sorted { ($0.key.path, $0.key.line, $0.key.side) < ($1.key.path, $1.key.line, $1.key.side) }
        var request = TaskReviseRequest(task: task, run: run, source: source,
                                        comments: ordered.map { ReviseComment(path: $0.key.path, line: $0.key.line, side: $0.key.side, note: $0.note) },
                                        note: note.isEmpty ? nil : note, idempotencyKey: UUID().uuidString.lowercased(), decision: decision)
        if let pending, pending.sameAsk(request) { request = pending }
        sending = true
        sendProblem = nil
        defer { sending = false }
        do {
            let sent = request, scope = bound(app)
            let result = try await app.withWorkProof {
                try await app.chatFetch(scope: scope) { try await $0.reviseTask(sent) }
            }
            pending = nil
            drafts = []
            overallNote = ""
            save()
            return result
        } catch {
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
    private let store = CompanionDiffDraftStore.standard()

    func review(task: String, run: Int, app: CompanionAppState) -> DiffReview {
        let scope = app.chatScope
        let key = "\(scope ?? "-")\u{0}\(task)#\(run)"
        if let found = reviews[key] { return found }
        // The demo (and a DEBUG frozen state) keeps drafts in memory only, as its Lead tab does; a pairing keeps its own file.
        let file = app.usesDemoData ? nil : app.pairedRecord.map { DiffReview.DraftsFile(store: store, machineId: $0.machineId, deviceId: $0.deviceId) }
        let made = DiffReview(task: task, run: run, scope: scope, file: file)
        if reviews.count > 12 { reviews = reviews.filter { $0.value.hasSomethingToSend } }
        reviews[key] = made
        return made
    }

    /// Forgets the reviews held in memory (another Mac, or the pairing was refused). Drafts on disk stay with their
    /// pairing until it is forgotten (CompanionAppState.dropData deletes them).
    func clear() { reviews.removeAll() }
}
