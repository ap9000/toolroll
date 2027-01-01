import Observation
import SwiftUI
import struct ToolrollShared.FeedbackNote
import class ToolrollShared.LiveRead
import class ToolrollShared.TaskChatScrollWait
import ToolrollCompanionCore
import ToolrollSharedUI
import UIKit

/// The exact offset of a measured row belongs to the enclosing scroll view.
private struct ChatScrollReference: UIViewRepresentable {
    let scroll: TaskChatScroll

    func makeUIView(context: Context) -> UIView {
        let view = UIView()
        view.isUserInteractionEnabled = false
        return view
    }

    func updateUIView(_ view: UIView, context: Context) { scroll.reference = view }
}

/// Where the page stands, and what keeps it there when it changes by itself. A person's own scrolling always goes first.
@MainActor
@Observable
final class TaskChatScroll {
    enum Hold: Equatable {
        case none
        /// The newest is in view, and stays in view.
        case end
        /// What the task asks for begins at the top.
        case ask
        case row(TaskChatPlace.Row)
    }
    /// The page's last point, and the one right after the chat.
    nonisolated static let end = "task.end"
    nonisolated static let ask = "task.chat.end"

    /// New words may move the page: its end is what is being read.
    private(set) var following = false
    /// More than a screen away from the end.
    private(set) var away = false
    /// The chat's last words are in view, or above it.
    private(set) var pastChat = false

    @ObservationIgnored private var hold = Hold.none
    @ObservationIgnored private var heldID: String?
    @ObservationIgnored private var rows: [String: CGRect] = [:]
    @ObservationIgnored private var chatTop: CGFloat = 0
    @ObservationIgnored private var chatEnd: CGFloat = 0
    @ObservationIgnored private var pageEnd: CGFloat = 0
    @ObservationIgnored private var viewport: CGFloat = 0
    @ObservationIgnored private var reading: TaskChatPlace.Row?
    @ObservationIgnored private var restorePending = false
    @ObservationIgnored private var moved = false
    private let motion = TaskChatScrollWait()
    private var scrolling: Bool { motion.isScrolling }
    @ObservationIgnored private var afterOpening: (() -> Void)?
    /// Markdown can change a row's height after the page first appears.
    @ObservationIgnored private var steps = 0
    @ObservationIgnored private var go: ((String, UnitPoint) -> Void)?
    @ObservationIgnored private var named: ((String) -> String?)?
    @ObservationIgnored fileprivate weak var reference: UIView?
    @ObservationIgnored private var latest = TaskChatScroll.end

    func connect(go: @escaping (String, UnitPoint) -> Void) { self.go = go }
    /// `named`: the row that has a row's place now.
    func connect(named: @escaping (String) -> String?) {
        self.named = named
        if case .row = hold {
            resolveRow()
            apply()
        }
    }

    private func resolveRow() {
        guard case .row(let row) = hold else { heldID = nil; return }
        heldID = row.id == Self.ask ? row.id : named?(row.id)
    }

    private var heldTop: CGFloat? {
        guard let heldID else { return nil }
        if heldID == Self.ask { return chatEnd }
        return rows[heldID].map { chatTop + $0.minY }
    }

    func follow(_ id: String) {
        latest = id
        if following { apply() }
    }

    // MARK: What the page does

    func open(asks: Bool, at place: TaskChatPlace.Row?, placed: (() -> Void)? = nil) {
        afterOpening = placed
        set(asks ? .ask : place.map(Hold.row) ?? .end)
        apply()
    }

    func toEnd() {
        set(.end)
        apply()
    }

    func toAsk() {
        set(.ask)
        apply()
    }

    /// The page goes somewhere for another reason.
    func release() { set(.none) }

    /// A question that comes while its end is being read is what the page shows next.
    func asks(_ asks: Bool) {
        switch hold {
        case .end where asks: set(.ask)
        case .ask where !asks: set(.end)
        default: return
        }
        apply()
    }

    /// Changes the chat's rows with what is being read left where it is.
    func keeping(_ change: () -> Void) {
        settle()
        let place = reading
        change()
        // A refresh can finish before the saved row has even been laid out.
        if hold == .none {
            // Someone still above the chat, at the task's title, has nothing in it to keep.
            set(place.map(Hold.row) ?? .none)
        }
        steps = 0
        apply()
    }

    /// Where someone was reading, for the next time. Nil at the end.
    var place: TaskChatPlace.Row? {
        settle()
        if case .row(let row) = hold { return row }
        return hold == .end || atEnd ? nil : reading
    }

    func apply() {
        // Scrolling from a geometry callback can make SwiftUI repeat the same layout within one frame.
        guard hold != .none, !restorePending else { return }
        restorePending = true
        Task { [weak self] in self?.restore() }
    }

    private func restore() {
        restorePending = false
        guard !scrolling, viewport > 0 else { return }
        defer { finishOpening() }
        switch hold {
        case .none: return
        case .end: go?(latest, .bottom)
        case .ask: go?(Self.ask, .top)
        case .row(let row):
            guard let id = heldID else { return }
            if let top = heldTop, align(top - row.top) { return }
            let anchor = TaskChatPlace.anchor(row, viewport: viewport)
            go?(id, UnitPoint(x: 0, y: min(1, max(0, anchor))))
        }
    }

    private var scrollView: UIScrollView? {
        var parent = reference?.superview
        while let view = parent {
            if let scroll = view as? UIScrollView { return scroll }
            parent = view.superview
        }
        return nil
    }

    var moving: Bool {
        guard let scroll = scrollView else { return false }
        return scroll.isTracking || scroll.isDragging || scroll.isDecelerating
    }

    /// A proportional anchor alone drifts as the navigation bar, shelf or measured row height changes.
    private func align(_ distance: CGFloat) -> Bool {
        guard abs(distance) > 1 else { return true }
        guard let scroll = scrollView else { return false }
        guard !moving else { return true }
        let inset = scroll.adjustedContentInset
        let bottom = scroll.contentSize.height + inset.bottom - scroll.bounds.height
        let offset = scroll.contentOffset
        let y = max(-inset.top, min(bottom, offset.y + distance))
        if abs(y - offset.y) > 1 { scroll.setContentOffset(CGPoint(x: offset.x, y: y), animated: false) }
        return true
    }

    private func finishOpening() {
        let finish = afterOpening
        afterOpening = nil
        finish?()
    }

    private func set(_ next: Hold) {
        hold = next
        resolveRow()
        steps = 0
        if following != (next == .end) { following = next == .end }
    }

    // MARK: What the page tells

    func row(_ id: String, at rect: CGRect) {
        rows[id] = rect
        moved = true
        if case .row(let row) = hold, heldID == id { correct(chatTop + rect.minY - row.top) }
        if hold == .end, id == latest, chatTop + rect.maxY > viewport { correct(chatTop + rect.maxY - viewport) }
    }

    func left(_ id: String) {
        // The rows also leave one by one when the page goes: what was being read is told before the first one does.
        settle()
        rows[id] = nil
    }

    func chatFrame(_ frame: CGRect) {
        chatTop = frame.minY
        chatEnd = frame.maxY
        moved = true
        look()
        if case .row(let row) = hold, let heldTop { correct(heldTop - row.top) }
        if hold == .ask, chatEnd > 0 { correct(chatEnd) }
        if hold == .end, latest == Self.ask, chatEnd > viewport { correct(chatEnd - viewport) }
    }

    func pageEnd(at y: CGFloat) {
        pageEnd = y
        moved = true
        if hold == .end, latest == Self.end, y > viewport { correct(y - viewport) }
        look()
    }

    func viewport(_ height: CGFloat) {
        let changed = abs(height - viewport) > 1
        viewport = height
        moved = true
        if changed { apply() }
        look()
    }

    func scrolling(_ now: Bool) {
        guard now != scrolling else { return }
        motion.setScrolling(now)
        if now {
            set(.none)
            finishOpening()
        } else if atEnd {
            set(.end)
        }
    }

    func leave() { motion.leave() }

    func rest() async throws { try await motion.rest() }

    private var atEnd: Bool { viewport > 0 && pageEnd <= viewport + 32 }

    private func look() {
        let far = viewport > 0 && pageEnd > viewport * 2 && !following
        if away != far { away = far }
        let past = viewport > 0 && chatEnd <= viewport + 1
        if pastChat != past { pastChat = past }
    }

    private func correct(_ distance: CGFloat) {
        guard !scrolling, !restorePending, abs(distance) > 1 else { return }
        // One that can't be reached, as near the page's end, is left where it is.
        guard steps < 6 else { return }
        steps += 1
        apply()
    }

    private func settle() {
        guard moved else { return }
        moved = false
        reading = TaskChatPlace.row(of: rows.map { .init(id: $0.key, top: Double(chatTop + $0.value.minY), height: Double($0.value.height)) }, viewport: Double(viewport))
            ?? (chatEnd <= 0 ? .init(id: Self.ask, top: Double(chatEnd), height: 0) : nil)
    }
}

/// One task's chat: its pages, the running agent's records after them, and the message being written.
@MainActor
@Observable
final class TaskChatModel {
    private(set) var chat = TaskChat()
    private(set) var loaded = false
    /// It opened with what this phone kept.
    private(set) var fromCopy = false
    /// The first read failed: the page shows the task as it did before chats.
    private(set) var failed = false
    private(set) var readingOlder = false
    private(set) var olderProblem: String?
    /// The page has scrolled to where it opens, so being near the chat's beginning means someone went there.
    private(set) var placed = false
    /// Only the message box writes it, so its words are the person's own.
    private(set) var draft = TaskChatDraft()
    /// More came than could be joined to what someone is reading further up: the newest pages, to go to when they ask.
    private(set) var newest: TaskChat?
    /// Something came at the end while someone was reading further up.
    private(set) var unseen = false
    private(set) var sending = false
    private(set) var sendProblem: String?

    private struct Opened: Equatable {
        let task: String
        let scope: String?
    }
    @ObservationIgnored private var opened: Opened?
    @ObservationIgnored private var visible = false
    @ObservationIgnored let scroll = TaskChatScroll()
    /// Where this chat was being read last time.
    @ObservationIgnored private(set) var place: TaskChatPlace.Row?
    /// Reads made since there was something to follow.
    @ObservationIgnored private var waits = 0
    @ObservationIgnored private var reads = LiveRead()
    @ObservationIgnored private var watch: Task<Void, Never>?

    /// Pages read on past an empty one before the person is asked to go on.
    private static let emptyPages = 4
    private static let gapPages = 4

    func currentConversation(for task: String, app: CompanionAppState) -> TaskChat? {
        guard loaded, !chat.isCopy, opened == Opened(task: task, scope: app.chatScope) else { return nil }
        return chat
    }

    func open(_ task: String, app: CompanionAppState) async {
        let next = Opened(task: task, scope: app.chatScope)
        if opened != next {
            stopWatching()
            opened = next
            chat = TaskChat()
            loaded = false
            fromCopy = false
            failed = false
            readingOlder = false
            olderProblem = nil
            placed = false
            newest = nil
            unseen = false
            place = nil
            waits = 0
            draft = app.messageDraft(task)
            sending = false
            sendProblem = nil
            reads = LiveRead()
            if let saved = app.savedChat(task) {
                chat = saved.chat.copy
                place = saved.place
                fromCopy = true
                loaded = true
            }
        }
        visible = true
        // Before the Mac has answered there is only what this phone kept.
        guard app.readsConversations else { return }
        await refresh(app)
    }

    func close(_ app: CompanionAppState) {
        visible = false
        scroll.leave()
        stopWatching()
        // At its end the newest page, kept when it was read, is enough: the earlier ones come by themselves on the way up.
        guard let asked = opened, loaded, let place = placed ? scroll.place : place else { return }
        app.keepChat(.init(chat: chat, place: place), of: asked.task, scope: asked.scope)
    }

    /// The end is on screen again.
    func seen() { if unseen { unseen = false } }

    /// Reads the newest page. Requests made while one runs become one more read.
    func refresh(_ app: CompanionAppState) async {
        await requestRead(app).value
    }

    @discardableResult
    private func requestRead(_ app: CompanionAppState) -> Task<Void, Never> {
        reads.request { [weak self] in await self?.read(app) }
    }

    private func read(_ app: CompanionAppState) async {
        guard let asked = opened, asked.scope == app.chatScope else { return }
        do {
            var page = try await app.taskConversation(asked.task)
            var next = TaskChat(page)
            let unread = next.live.map { $0.cursor == nil && !next.hasNoLog($0.run) } ?? false
            if next.items.isEmpty || unread, next.older != nil {
                next = try await Self.filled(next, task: asked.task, app: app)
                // A long log the Mac had to read whole first. It knows its end now, and what to follow from there.
                page = try await app.taskConversation(asked.task)
                next.showAgain(page)
            }
            guard asked == opened, asked.scope == app.chatScope else { return }
            if !page.items.isEmpty { app.storeChat(page, of: asked.task, scope: asked.scope) }
            // More than a page came since: read back to what is here, so that nothing between goes missing.
            for _ in 0..<Self.gapPages {
                guard asked == opened, !chat.joins(next), let cursor = next.older else { break }
                guard next.addOlder(try await app.taskConversation(asked.task, before: cursor), before: cursor) else { break }
            }
            guard asked == opened, asked.scope == app.chatScope else { return }
            if !loaded { await Self.prepareReplies(next.items) }
            // Rows never change under a moving finger.
            try await scroll.rest()
            guard asked == opened, asked.scope == app.chatScope else { return }
            // `chat` as it is now: earlier pages may have come in while these were read.
            let last = chat.items.last?.key
            if chat.joins(next) || scroll.following {
                scroll.keeping { chat.take(next) }
                newest = nil
            } else {
                newest = next
            }
            if loaded, !scroll.following, !scroll.pastChat, last != next.items.last?.key { unseen = true }
            if visible, !page.items.isEmpty {
                app.keepChat(.init(chat: TaskChat(page)), of: asked.task, scope: asked.scope)
            }
            loaded = true
            failed = false
            follow(app)
        } catch {
            guard !lost(error, asked, app: app), asked == opened, !(error is CancellationError) else { return }
            if !loaded { failed = true }
            // Nothing else reads again while the connection itself stays up.
            stopWatching()
            let moved = (error as? CompanionRPCError)?.code == CompanionRPCError.invalidCursor
            if chat.live != nil || !loaded || moved { later(app) }
        }
    }

    /// The Mac says this task, or this iPhone's access, is gone: so is everything of it here.
    private func lost(_ error: Error, _ asked: Opened, app: CompanionAppState) -> Bool {
        guard TaskChatAccess.isGone((error as? CompanionRPCError)?.code) else { return false }
        app.keepChat(nil, of: asked.task, scope: asked.scope)
        guard asked == opened else { return true }
        stopWatching()
        chat = TaskChat()
        newest = nil
        loaded = false
        failed = true
        return true
    }

    func goToNewest(_ app: CompanionAppState) {
        if let next = newest {
            chat = next
            newest = nil
            follow(app)
        }
        unseen = false
        scroll.toEnd()
    }

    /// The first measurement needs the final paragraph breaks and code blocks, especially above the reader.
    private static func prepareReplies(_ items: [ConversationItem]) async {
        let entries: [(messageId: String, text: String)] = items.compactMap { item in
            guard case .agent(let key, _, _, let text, _, _) = item else { return nil }
            return (key, text)
        }
        if !entries.isEmpty { await ChatMarkdownCache.shared.prewarm(entries).value }
    }

    /// A page can be empty with more before it. Reads at least one more, and on until something shows.
    private static func filled(_ start: TaskChat, task: String, app: CompanionAppState) async throws -> TaskChat {
        var chat = start
        for read in 0..<emptyPages {
            guard chat.items.isEmpty || read == 0, let cursor = chat.older else { break }
            guard chat.addOlder(try await app.taskConversation(task, before: cursor), before: cursor) else { break }
        }
        return chat
    }

    func position(asks: Bool) {
        let asked = opened
        scroll.open(asks: asks, at: place) { [weak self] in
            guard let self, asked == self.opened else { return }
            self.placed = true
        }
    }

    /// Reads the page before the oldest one here. What is on screen stays where it is.
    func readOlder(_ app: CompanionAppState) async {
        guard let asked = opened, !readingOlder, chat.older != nil else { return }
        readingOlder = true
        olderProblem = nil
        defer { if asked == opened { readingOlder = false } }
        let count = chat.items.count
        do {
            for _ in 0..<Self.emptyPages {
                guard chat.items.count == count, let cursor = chat.older else { return }
                let page = try await app.taskConversation(asked.task, before: cursor)
                guard asked == opened, asked.scope == app.chatScope else { return }
                await Self.prepareReplies(page.items)
                try await scroll.rest()
                guard asked == opened, asked.scope == app.chatScope else { return }
                // The newest page was read meanwhile and starts elsewhere: this one answers an old question.
                var added = false
                scroll.keeping { added = chat.addOlder(page, before: cursor) }
                guard added else { return }
            }
        } catch let error as CompanionRPCError where error.code == CompanionRPCError.invalidCursor {
            guard asked == opened else { return }
            // The place no longer exists, as after a log was replaced. The newest page is always right.
            chat.expire()
            await refresh(app)
        } catch {
            guard !lost(error, asked, app: app), asked == opened, !(error is CancellationError) else { return }
            olderProblem = loadFailureMessage(error)
        }
    }

    // MARK: The running agent

    private func stopWatching() {
        watch?.cancel()
        watch = nil
    }

    private func follow(_ app: CompanionAppState) {
        stopWatching()
        guard visible, newest == nil, let asked = opened, let live = chat.live else { return }
        guard let cursor = live.cursor else {
            // A run that just began has no log yet, unless the page says it never will.
            return chat.hasNoLog(live.run) ? () : later(app)
        }
        waits = 0
        watch = Task { [weak self] in
            var full = false
            do {
                let records = try await app.watchConversation(run: live.run, cursor: cursor)
                for try await record in records {
                    guard let self, !Task.isCancelled, asked == self.opened else { return }
                    self.chat.append(record)
                    if record.kind == .say || record.kind == .reviewer {
                        if !self.scroll.following, !self.scroll.pastChat, !self.unseen { self.unseen = true }
                        self.requestRead(app)
                    }
                    full = self.chat.tailIsFull
                    if full { break }
                }
            } catch {}
            // The run ended, the connection dropped or the tail is full: the newest page says what is true now.
            guard let self, !Task.isCancelled, asked == self.opened else { return }
            if full { await self.refresh(app) } else { self.later(app) }
        }
    }

    /// Reads the newest page again, less and less often.
    private func later(_ app: CompanionAppState) {
        guard visible, let asked = opened else { return }
        let seconds = min(30, 2 << min(waits, 4))
        waits += 1
        watch = Task { [weak self] in
            try? await Task.sleep(for: .seconds(seconds))
            guard let self, !Task.isCancelled, asked == self.opened else { return }
            await self.refresh(app)
        }
    }

    // MARK: Writing

    /// Whether the chat on screen is that attempt's, as the Mac last told it. Only then does it take a message.
    func shows(attempt run: Int) -> Bool { newest == nil && chat.shows(attempt: run) }

    /// The words are for the attempt on screen, never for one that isn't.
    func write(_ text: String, app: CompanionAppState) {
        guard text != draft.text else { return }
        change(app) { $0.write(text, seen: chat.attempt) }
    }

    /// The person chose the attempt that works now, after theirs ended.
    func sendToNewAttempt(run: Int, app: CompanionAppState) async {
        guard shows(attempt: run) else { return }
        change(app) { $0.move(to: run) }
        await send(run: run, app: app)
    }

    private func change(_ app: CompanionAppState, _ edit: (inout TaskChatDraft) -> Void) {
        guard let asked = opened, asked.scope == app.chatScope else { return }
        let was = draft
        edit(&draft)
        app.saveMessageDraft(draft, was: was, task: asked.task, scope: asked.scope)
    }

    func send(run: Int, app: CompanionAppState) async {
        let original = draft.text
        let note = FeedbackNote(original)
        // Never to an attempt the writer didn't see. The Mac checks again that this one is still working.
        guard let asked = opened, draft.run == run, shows(attempt: run), note.canSend, !sending, app.canRunActions else { return }
        sending = true
        sendProblem = nil
        defer { if asked == opened { sending = false } }
        do {
            _ = try await app.steerTask(taskId: asked.task, run: run, note: note.text, typed: true)
            guard asked == opened else { return }
            if draft.text.utf8.elementsEqual(original.utf8) { change(app) { $0.write("", seen: nil) } }
            await refresh(app)
        } catch {
            guard asked == opened else { return }
            sendProblem = (error as? CompanionRPCError)?.message ?? loadFailureMessage(error)
        }
    }
}

/// Keeps the chat read while its task is on screen. It draws nothing, so its reads never redraw the page.
struct TaskChatReader: View {
    let app: CompanionAppState
    let task: String
    let chat: TaskChatModel

    private struct Reading: Hashable {
        let task: String
        let scope: String?
        let on: Bool
        let tick: Int
        let offline: Bool
        let run: Int?
    }

    var body: some View {
        Color.clear
            .allowsHitTesting(false)
            .task(id: Reading(task: task, scope: app.chatScope, on: app.readsConversations, tick: app.refreshTick, offline: app.isOffline,
                              run: app.steps(task).value?.liveRun)) {
                guard app.readsConversations || app.awaitsMac else { chat.close(app); return }
                await chat.open(task, app: app)
            }
            .background {
                TaskLiveTickObserver(taskBox: app.taskBox(task)) {
                    guard app.readsConversations, app.canAutoRefresh else { return }
                    Task { await chat.refresh(app) }
                }
            }
            .onDisappear { chat.close(app) }
    }
}

struct TaskChatView: View {
    let app: CompanionAppState
    let model: TaskChatModel
    let elsewhere: TaskChat.Elsewhere
    /// Opens a run's changed files, when they are on this page.
    let openChanges: (Int) -> (() -> Void)?
    @State private var open: Set<String> = []
    @State private var nearStart = false
    @Namespace private var chatSpace
    /// How far before the chat's beginning the page before it is read, in screens.
    private nonisolated static let ahead: CGFloat = 1.5

    @Environment(\.dynamicTypeSize) private var typeSize
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    var body: some View {
        let chat = model.chat
        let rows = chat.rows(elsewhere: elsewhere)
        let scroll = model.scroll
        let space = chatSpace
        VStack(spacing: 0) {
            // Only fetched pages are here. Estimated heights oscillate when long replies alternate with single-line steps.
            VStack(alignment: .leading, spacing: 14) {
                if let agent = chat.agent, !chat.items.contains(where: { item in
                    if case .started(_, _, _, _, let provider, _, let model) = item {
                        return provider == agent.provider && model == agent.model
                    }
                    return false
                }) { header(agent) }
                if !model.loaded {
                    HStack { Spacer(); ProgressView(); Spacer() }.padding(.vertical, 16)
                }
                if chat.older != nil { olderButton }
                ForEach(rows) { row in
                    Group {
                        switch row {
                        case .item(let id, let item): self.item(id, item, live: chat.live?.run)
                        case .steps(let group): steps(group)
                        case .said(_, let text): spoken(by: chat.agentName(run: chat.live?.run)) { prose(text, id: "", streaming: true) }
                        }
                    }
                    .id(row.id)
                    .onGeometryChange(for: CGRect.self) { $0.frame(in: .named(space)) } action: { scroll.row(row.id, at: $0) }
                    .onDisappear { scroll.left(row.id) }
                }
            }
            .accessibilityElement(children: .contain)
            .accessibilityIdentifier("task.chat")
            Color.clear.frame(height: 0).id(TaskChatScroll.ask)
                .accessibilityHidden(true)
        }
        .coordinateSpace(name: space)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background { ChatScrollReference(scroll: scroll).accessibilityHidden(true) }
        .onGeometryChange(for: CGRect.self) { $0.frame(in: .scrollView) } action: { scroll.chatFrame($0) }
        .onGeometryChange(for: CGFloat.self) { $0.bounds(of: .scrollView)?.height ?? 0 } action: { scroll.viewport($0) }
        .onGeometryChange(for: Bool.self) { geometry in
            guard let height = geometry.bounds(of: .scrollView)?.height, height > 0 else { return false }
            return geometry.frame(in: .scrollView).minY > -height * Self.ahead
        } action: { nearStart = $0 }
        // A page that adds little leaves the beginning near, and its new cursor asks for the one before it. A failed one
        // leaves the same cursor: the person tries again.
        .onChange(of: model.placed && nearStart && !app.isOffline ? chat.older : nil) { _, cursor in
            if cursor != nil { readOlder() }
        }
        .onChange(of: rows.map(\.id), initial: true) {
            scroll.connect(named: { TaskChatPlace.id(of: $0, in: rows) })
        }
        .onChange(of: latest(in: rows), initial: true) { _, id in scroll.follow(id) }
    }

    /// The build controls below a running chat can fill the screen, especially with the keyboard up.
    private func latest(in rows: [TaskChatRow]) -> String {
        guard model.chat.attempt != nil else { return TaskChatScroll.end }
        if app.shelfKeyboardUp || typeSize.isAccessibilitySize, case .steps = rows.last {
            switch rows.dropLast().last {
            case .said(let id, _), .item(let id, .agent): return id
            default: break
            }
        }
        return TaskChatScroll.ask
    }

    private func readOlder() {
        Task { await model.readOlder(app) }
    }

    private func header(_ agent: ConversationAgent) -> some View {
        HStack(spacing: 8) {
            AgentMark(id: agent.provider, size: 20)
            Text(verbatim: agent.name).font(.subheadline.weight(.semibold)).foregroundStyle(ToolrollTheme.ink)
            if let model = agent.model {
                Text(verbatim: model).font(.subheadline).foregroundStyle(ToolrollTheme.muted)
            }
        }
        .lineLimit(typeSize.isAccessibilitySize ? nil : 1)
        .accessibilityElement(children: .combine)
    }

    /// Earlier pages come by themselves on the way up. This is for a failed one, and for anyone who gets here first.
    private var olderButton: some View {
        VStack(alignment: .leading, spacing: 4) {
            Button(action: readOlder) {
                HStack(spacing: 8) {
                    if model.readingOlder { ProgressView().controlSize(.small) }
                    Text(model.olderProblem == nil ? "Show earlier" : "Try again")
                }
                .frame(minHeight: DesignTokens.targetTouch)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .font(.subheadline.weight(.medium))
            .foregroundStyle(ToolrollTheme.ink)
            .disabled(model.readingOlder || app.isOffline)
            .accessibilityIdentifier("task.chat.earlier")
            if let problem = model.olderProblem { quiet(problem) }
        }
    }

    // MARK: One thing in the chat

    @ViewBuilder
    private func item(_ id: String, _ item: ConversationItem, live: Int?) -> some View {
        switch item {
        case .request(_, _, let text, let cut, let by, let mine, let from):
            TaskChatWordsRow(text: text, cut: cut == true, by: by, mine: mine, from: from, request: true)
        case .message(_, _, let text, let cut, let by, let mine, let from, let context, _, let receipt):
            VStack(alignment: .trailing, spacing: 6) {
                TaskChatWordsRow(text: text, cut: cut == true, by: by, mine: mine, from: from, context: context)
                MessageReceipt(state: receipt, agent: receipt == "sent" ? "" : model.chat.agent?.name ?? "The agent",
                               alignment: TaskChatWords.sender(from: from, by: by, mine: mine, request: false) == nil ? .trailing : .leading)
            }
        case .agent(_, _, let run, let text, let cut, _):
            spoken(by: model.chat.agentName(run: run)) {
                prose(text, id: id)
                if cut == true { quiet("The rest is too long to show here.") }
            }
        case .question(_, _, let run, _, _, let text, let cut, let state):
            VStack(alignment: .leading, spacing: 4) {
                Text(verbatim: text).font(.body.weight(.semibold)).foregroundStyle(ToolrollTheme.ink).textSelection(.enabled)
                    .accessibilityLabel("\(model.chat.agentName(run: run) ?? "The agent") asks: \(text)")
                if cut == true { quiet("The rest is too long to show here.") }
                if state == "closed" { quiet("Closed without an answer") }
            }
            .fixedSize(horizontal: false, vertical: true)
        case .answer(_, _, _, let text, let note, let cut, let by, let mine, let from):
            // The choice is the person's act; the words sent with it are theirs only when the server proved it.
            VStack(alignment: .trailing, spacing: 6) {
                Label(TaskChatWords.chose(text, from: from, by: by, mine: mine), systemImage: "checkmark")
                    .font(.subheadline.weight(.medium)).foregroundStyle(ToolrollTheme.ink)
                    .fixedSize(horizontal: false, vertical: true)
                    .frame(maxWidth: .infinity, alignment: mine ? .trailing : .leading)
                if let note { TaskChatWordsRow(text: note, cut: cut == true, by: by, mine: mine, from: from) }
            }
        case .plan(_, _, _, _, let change, let status, let text, let cut):
            fold(id, words: TaskChatWords.plan(change: change, status: status), symbol: "list.bullet.clipboard") {
                prose(text, id: id)
                if cut == true { quiet("The rest is too long to show here.") }
            }
        case .files(_, _, let run, let count, let additions, let deletions, let files):
            TaskChatFiles(count: count, additions: additions, deletions: deletions, files: files, open: openChanges(run))
        case .revision(_, _, _, let notes, let more):
            VStack(alignment: .leading, spacing: 8) {
                quiet("Sent back for changes")
                ForEach(Array(notes.enumerated()), id: \.offset) { _, note in
                    TaskChatWordsRow(text: note.text, cut: note.cut == true, by: note.by, mine: note.mine, from: note.from, context: note.context,
                                     place: note.path.map { path in note.line.map { "\(path), line \($0)" } ?? path })
                }
                if more > 0 { quiet(more == 1 ? "1 more note" : "\(more) more notes") }
            }
        case .started(_, _, let run, let role, _, let agent, let model):
            quiet(run == live ? TaskChatWords.started(agent: agent, role: role, model: model) : TaskChatWords.ran(agent: agent, role: role, model: model))
        case .ended(_, _, _, _, let outcome, let text):
            VStack(alignment: .leading, spacing: 4) {
                quiet(TaskChatWords.ended(outcome))
                if let text { Text(verbatim: text).font(.subheadline).foregroundStyle(ToolrollTheme.ink).fixedSize(horizontal: false, vertical: true) }
            }
        case .gone(_, _, _, let reason, let computer):
            quiet(TaskChatWords.gone(reason, computer: computer))
        case .step, .other:
            EmptyView()
        }
    }

    /// An agent's words look like nobody else's. VoiceOver says whose they are on the way in, before anything they claim, and
    /// still goes through their paragraphs and code one by one.
    private func spoken<Words: View>(by agent: String?, @ViewBuilder words: () -> Words) -> some View {
        VStack(alignment: .leading, spacing: 4) { words() }
            .accessibilityElement(children: .contain)
            .accessibilityLabel("\(agent ?? "The agent") said")
    }

    private func prose(_ text: String, id: String, streaming: Bool = false) -> some View {
        ReplyText(text: text, messageId: id, streaming: streaming, spacedParagraphs: true)
    }

    private func quiet(_ words: String) -> some View {
        Text(verbatim: words).font(.footnote).foregroundStyle(ToolrollTheme.muted).fixedSize(horizontal: false, vertical: true)
    }

    // MARK: Steps

    @ViewBuilder
    private func steps(_ group: TaskChatSteps) -> some View {
        let single = group.steps.count == 1 && group.steps.first.map { $0.why == nil && $0.tool != "delegate" } == true
        Group {
            if group.working {
                TimelineView(.periodic(from: .now, by: 1)) { time in stepsLine(group, single: single, now: time.date) }
            } else {
                stepsLine(group, single: single, now: .distantPast)
            }
        }
    }

    @ViewBuilder
    private func stepsLine(_ group: TaskChatSteps, single: Bool, now: Date) -> some View {
        let duration = group.duration(now: now)
        if single {
            line(group.words, symbol: group.symbol, duration: duration, failed: group.failed, chevron: nil).frame(minHeight: 28)
        } else {
            // Any of its steps' names: earlier steps may join the line and give it a new first one.
            fold(group.id, others: group.steps.map(\.id), words: group.words, symbol: group.symbol, duration: duration, failed: group.failed) {
                ForEach(group.steps) { step in
                    VStack(alignment: .leading, spacing: 2) {
                        Label(step.words, systemImage: step.symbol)
                            .foregroundStyle(step.ok == false ? ToolrollTheme.danger : ToolrollTheme.ink)
                        if step.ok == false { quiet("Failed") }
                        if let why = step.why { quiet(why) }
                    }
                    .font(.footnote)
                    .fixedSize(horizontal: false, vertical: true)
                    .accessibilityElement(children: .combine)
                }
            }
        }
    }

    private func fold<Detail: View>(_ id: String, others: [String] = [], words: String, symbol: String, duration: String? = nil, failed: Int = 0,
                                    @ViewBuilder detail: () -> Detail) -> some View {
        let shown = open.contains(id) || others.contains(where: open.contains)
        return VStack(alignment: .leading, spacing: 8) {
            Button {
                withAnimation(reduceMotion ? nil : .easeInOut(duration: 0.2)) {
                    if shown { open.subtract(others + [id]) } else { open.insert(id) }
                }
            } label: {
                line(words, symbol: symbol, duration: duration, failed: failed, chevron: shown)
                    .frame(minHeight: DesignTokens.targetTouch)
                    .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            // As tall as its words on the page, 44 points to the finger.
            .padding(.vertical, -8)
            .accessibilityValue(shown ? "Expanded" : "Collapsed")
            if shown {
                VStack(alignment: .leading, spacing: 8) { detail() }
                    .padding(.leading, 28)
                    .transition(.opacity)
            }
        }
    }

    private func line(_ words: String, symbol: String, duration: String?, failed: Int, chevron: Bool?) -> some View {
        HStack(spacing: DesignTokens.spaceSm) {
            Image(systemName: symbol).frame(width: 20).accessibilityHidden(true)
            ViewThatFits(in: .horizontal) {
                HStack(spacing: DesignTokens.spaceSm) {
                    Text(verbatim: words).fixedSize()
                    failureCount(failed).fixedSize()
                    Spacer(minLength: 0)
                    if let duration { Text(verbatim: duration).monospacedDigit().fixedSize() }
                }
                VStack(alignment: .leading, spacing: DesignTokens.spaceXs) {
                    Text(verbatim: words)
                    failureCount(failed)
                }
                .multilineTextAlignment(.leading)
                .fixedSize(horizontal: false, vertical: true)
                .frame(maxWidth: .infinity, alignment: .leading)
            }
            if let chevron {
                Image(systemName: "chevron.right")
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(ToolrollTheme.subtle)
                    .rotationEffect(.degrees(chevron ? 90 : 0))
                    .accessibilityHidden(true)
            }
        }
        .font(.subheadline)
        .foregroundStyle(ToolrollTheme.muted)
        .accessibilityElement(children: .combine)
        .accessibilityLabel(Text(verbatim: [words, failed > 0 ? "\(failed) failed" : nil, duration].compactMap { $0 }.joined(separator: ", ")))
    }

    @ViewBuilder
    private func failureCount(_ failed: Int) -> some View {
        if failed > 0 { Text("\(failed) failed").foregroundStyle(ToolrollTheme.danger) }
    }
}

/// Someone's words. Only words the server proved the reader typed read as "You". A name shows only where it tells something:
/// touch and hold, and VoiceOver, always say whose they are.
struct TaskChatWordsRow: View {
    let text: String
    let cut: Bool
    let by: String?
    let mine: Bool
    let from: String
    var context: String?
    var place: String?
    /// What the task asks for, at the beginning of its chat.
    var request = false

    var body: some View {
        let sender = TaskChatWords.sender(from: from, by: by, mine: mine, request: request)
        let spoken = TaskChatWords.spoken(from: from, by: by, mine: mine, request: request)
        let trailing = sender == nil
        VStack(alignment: trailing ? .trailing : .leading, spacing: 4) {
            if let place { note(place) }
            if sender == nil {
                OperatorBubble(text: text, status: nil)
                    .accessibilityElement(children: .ignore)
                    .accessibilityLabel("\(spoken): \(text)")
            } else {
                Text(verbatim: text)
                    .font(.body)
                    .foregroundStyle(ToolrollTheme.ink)
                    .padding(.horizontal, 14)
                    .padding(.vertical, 10)
                    .background(ToolrollTheme.raised, in: RoundedRectangle(cornerRadius: 18, style: .continuous))
                    .fixedSize(horizontal: false, vertical: true)
                    .padding(trailing ? .leading : .trailing, 48)
            }
            if let sender { note(sender) }
            if cut { note("The rest is too long to show here.") }
            if let context { note("Sent with it: \(context)") }
        }
        .frame(maxWidth: .infinity, alignment: trailing ? .trailing : .leading)
        .accessibilityElement(children: .combine)
        .contextMenu {
            Section(spoken) {
                Button { UIPasteboard.general.string = text } label: { Label("Copy", systemImage: "doc.on.doc") }
            }
        }
    }

    private func note(_ words: String) -> some View {
        Text(verbatim: words).font(.caption).foregroundStyle(ToolrollTheme.muted).fixedSize(horizontal: false, vertical: true)
    }
}

private struct TaskChatFiles: View {
    let count: Int
    let additions: Int
    let deletions: Int
    let files: [ConversationFile]
    let open: (() -> Void)?
    @Environment(\.toolrollThemeColors) private var colors

    var body: some View {
        if let open {
            Button(action: open) { card }.buttonStyle(.plain).accessibilityHint("Shows the changes")
        } else {
            card
        }
    }

    private var card: some View {
        VStack(alignment: .leading, spacing: 10) {
            HStack(spacing: 8) {
                Image(systemName: "doc.text")
                    .font(.subheadline.weight(.semibold))
                    .foregroundStyle(colors.tint)
                    .accessibilityHidden(true)
                Text(count == 1 ? "1 file changed" : "\(count) files changed")
                    .font(.subheadline.weight(.semibold))
                Spacer(minLength: 8)
                counts(additions, deletions)
                    .padding(.horizontal, 8)
                    .padding(.vertical, 3)
                    .background(colors.surfaceRaised, in: Capsule())
                    .overlay(Capsule().strokeBorder(ToolrollTheme.border, lineWidth: 0.5))
                if open != nil {
                    Image(systemName: "chevron.right")
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(ToolrollTheme.subtle)
                        .accessibilityHidden(true)
                }
            }
            if !files.isEmpty {
                VStack(alignment: .leading, spacing: 0) {
                    ForEach(Array(files.enumerated()), id: \.offset) { index, file in
                        HStack(spacing: 8) {
                            FileTypeIcon(path: file.path, size: 14)
                            Text(verbatim: file.path)
                                .font(.footnote.monospaced())
                                .lineLimit(1)
                                .truncationMode(.middle)
                            Spacer(minLength: 8)
                            // A picture or another binary file has no counts.
                            if let added = file.additions, let removed = file.deletions { counts(added, removed) }
                        }
                        .padding(.horizontal, 12)
                        .padding(.vertical, 8)
                        if index + 1 < files.count || count > files.count {
                            Rectangle()
                                .fill(ToolrollTheme.border)
                                .frame(height: 0.5)
                                .padding(.leading, 34)
                        }
                    }
                    if count > files.count {
                        Text("\(count - files.count) more")
                            .font(.caption.weight(.medium))
                            .foregroundStyle(ToolrollTheme.muted)
                            .padding(.horizontal, 12)
                            .padding(.vertical, 7)
                    }
                }
                .background(colors.surfaceField, in: RoundedRectangle(cornerRadius: DesignTokens.Radius.small, style: .continuous))
                .overlay(
                    RoundedRectangle(cornerRadius: DesignTokens.Radius.small, style: .continuous)
                        .strokeBorder(ToolrollTheme.border, lineWidth: 0.5)
                )
            }
        }
        .foregroundStyle(ToolrollTheme.ink)
        .padding(14)
        .frame(maxWidth: .infinity, alignment: .leading)
        .card(radius: DesignTokens.Radius.card)
        .accessibilityElement(children: .combine)
    }

    private func counts(_ added: Int, _ removed: Int) -> some View {
        (Text("+\(added)").foregroundColor(DesignTokens.diffAdded) + Text(" ") + Text("−\(removed)").foregroundColor(DesignTokens.diffRemoved))
            .font(.footnote.weight(.medium).monospacedDigit())
            .fixedSize()
            .accessibilityLabel("\(added) added, \(removed) removed")
    }
}

/// Tells when a finger, or something it started, moves the page. The app's own changes to it don't count.
struct ScrollPhases: ViewModifier {
    let scroll: TaskChatScroll
    @GestureState private var dragging = false
    @State private var coasting = false

    func body(content: Content) -> some View {
        tracking(content).onDisappear {
            coasting = false
            scroll.leave()
        }
    }

    @ViewBuilder private func tracking(_ content: Content) -> some View {
        if #available(iOS 18, *) {
            content.onScrollPhaseChange { _, phase in scroll.scrolling(phase == .interacting || phase == .decelerating) }
        } else {
            content.simultaneousGesture(DragGesture(minimumDistance: 1)
                .updating($dragging) { _, active, _ in active = true })
                .onChange(of: dragging) { _, active in
                    coasting = !active && scroll.moving
                    scroll.scrolling(active || coasting)
                }
                .background {
                    if coasting {
                        TimelineView(.animation) { frame in
                            Color.clear.onChange(of: frame.date) {
                                if !scroll.moving {
                                    coasting = false
                                    scroll.scrolling(false)
                                }
                            }
                        }
                        .allowsHitTesting(false)
                    }
                }
        }
    }
}

/// The way back to the end from further up. Apart, so that it redraws nothing else.
struct TaskChatJump: View {
    let app: CompanionAppState
    let model: TaskChatModel
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    var body: some View {
        let more = model.newest != nil, new = more || model.unseen
        let shown = model.loaded && !model.scroll.following && (more || (!model.scroll.pastChat && (new || model.scroll.away)))
        Group {
            if shown { JumpToLatestButton(newReply: new, crew: true) { model.goToNewest(app) }.padding(.bottom, 8).transition(.opacity) }
        }
        .animation(ToolrollMotion.fast(reduceMotion: reduceMotion), value: shown)
    }
}

/// A message to the agent that is working now. When its attempt ends first, the words stay, and say so.
struct TaskChatComposer: View {
    let app: CompanionAppState
    let model: TaskChatModel
    /// The attempt that takes messages now. Nil: none does, and there are unsent words.
    let run: Int?

    var body: some View {
        let note = FeedbackNote(model.draft.text)
        let standing = model.draft.standing(live: run, shown: run.map(model.shows) ?? false)
        VStack(alignment: .leading, spacing: 6) {
            if standing == .waiting, model.newest != nil {
                VStack(alignment: .leading, spacing: 4) {
                    Text("More has happened in this chat. Read the latest before you send.")
                        .font(.footnote).foregroundStyle(ToolrollTheme.ink).fixedSize(horizontal: false, vertical: true)
                    Button("Go to the latest") { model.goToNewest(app) }.buttonStyle(ThemeButtonStyle(.secondary))
                }
                .padding(.horizontal, 6)
            } else if standing == .moved || standing == .ended {
                VStack(alignment: .leading, spacing: 4) {
                    Text(standing == .moved ? "Attempt \(run.map { "#\($0) " } ?? "")started while you were writing. Your message hasn’t been sent."
                         : "The attempt you were writing to has ended. Your message hasn’t been sent.")
                        .font(.footnote).foregroundStyle(ToolrollTheme.ink).fixedSize(horizontal: false, vertical: true)
                        .accessibilityIdentifier("task.chat.message.held")
                    if standing == .moved, let run {
                        Button("Send to attempt #\(run)") { Task { await model.sendToNewAttempt(run: run, app: app) } }
                            .buttonStyle(ThemeButtonStyle(.secondary, busy: model.sending))
                            .disabled(!note.canSend || !app.canRunActions || model.sending)
                    } else {
                        Button("Copy") { UIPasteboard.general.string = model.draft.text }.buttonStyle(ThemeButtonStyle(.secondary))
                    }
                }
                .padding(.horizontal, 6)
            }
            if let problem = model.sendProblem {
                Text(verbatim: problem).font(.footnote).foregroundStyle(ToolrollTheme.danger).fixedSize(horizontal: false, vertical: true)
                    .padding(.horizontal, 6)
            }
            FeedbackCount(note)
            InlineComposer(text: Binding(get: { model.draft.text }, set: { model.write($0, app: app) }), prompt: "Message \(model.chat.agent?.name ?? "the agent")",
                           action: "Send", identifier: "task.chat.message", fieldIdentifier: "task.chat.message",
                           busy: model.sending, enabled: standing == .ready && run != nil && note.canSend && app.canRunActions) {
                if let run { Task { await model.send(run: run, app: app) } }
            }
        }
        .composerDock()
    }
}

/// After a run: its agent can't answer here yet, so these are the two ways on.
struct TaskChatAfter: View {
    let change: (() -> Void)?
    let askLead: () -> Void

    var body: some View {
        CardActionRow {
            if let change {
                Button("Change", action: change).buttonStyle(ThemeButtonStyle(.secondary)).accessibilityHint("Sends the result back with your notes")
            }
            Button("Ask the Lead", action: askLead).buttonStyle(ThemeButtonStyle(.secondary))
        }
    }
}
