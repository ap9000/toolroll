import Foundation
import Observation
import ToolrollCompanionCore

/// The app's two tabs.
enum RootTab: Hashable {
    case work
    case lead
}

/// The Lead tab: one conversation on screen (the central thread or a task's), its live reply, and this phone's sends.
///
/// Rules it keeps:
/// - Nothing is sent without a tap. A message typed while the Mac can't be reached stays a draft ("Draft — tap Send when
///   your Mac is back"); it is never queued (threat model invariant 8).
/// - A tap makes one idempotency key. A send whose outcome is ambiguous (the connection dropped mid-call, no answer in
///   time) is retried automatically with that same key, for at most 24 hours; after that it reads "Couldn't confirm —
///   check the conversation". A refusal is final for that key; Retry is a new tap with a new key.
/// - Drafts, sends and the last conversation read are kept per pairing and wiped when the pairing goes.
@MainActor
@Observable
final class LeadChatModel {
    enum Phase: Equatable {
        case idle
        case loading
        case loaded
        /// The Mac's own words (or ours) for why the conversation couldn't be read.
        case failed(String)
        /// The account is a viewer: the lead talks with approvers only.
        case notApprover
        /// The Mac is older than lead chat.
        case unsupported
    }

    @ObservationIgnored private weak var app: CompanionAppState?
    @ObservationIgnored private let store = CompanionChatBookStore.standard()

    var tab: RootTab = .work
    private(set) var thread: ChatThread = .lead
    private(set) var threadTitle = "Lead"
    private(set) var chat: PhoneChat?
    private(set) var phase: Phase = .idle
    /// What's shown is the last conversation read (the Mac can't be reached right now).
    private(set) var stale = false
    private(set) var savedAt: Date?
    /// The reply being written now, as the Mac last showed it.
    private(set) var live: ChatTurnSnapshot?
    private(set) var book = CompanionChatBook(machineId: "", deviceId: "")
    /// A refusal to show above the composer (cleared on the next edit or send).
    var notice: String?

    // Haptic triggers.
    private(set) var sentCount = 0
    private(set) var firstTokenCount = 0
    private(set) var errorCount = 0
    /// Bumped when new reply content arrives (the view scrolls or shows "New reply").
    private(set) var replyTick = 0

    @ObservationIgnored private var bookIdentity: String?
    @ObservationIgnored private var stream = ChatStreamState(threadKey: "lead")
    @ObservationIgnored private var watchTask: Task<Void, Never>?
    @ObservationIgnored private var retryTask: Task<Void, Never>?
    @ObservationIgnored private var saveTask: Task<Void, Never>?
    @ObservationIgnored private var inFlight: Set<String> = []
    @ObservationIgnored private var visible = false
    @ObservationIgnored private var tokenTurn: Int?
    /// Invalidated whenever the shown thread changes or the Mac refuses access: anything started before is discarded.
    @ObservationIgnored private var readGate = ChatReadGate()

    func attach(_ app: CompanionAppState) {
        self.app = app
        #if DEBUG
        // DEBUG only, for screenshots: `--lead-tab` opens the Lead tab; `--lead-task <id>` a task's thread;
        // `--lead-draft <text>` fills the composer; `--lead-send <text>` sends it once the conversation has loaded.
        let args = ProcessInfo.processInfo.arguments
        if args.contains("--lead-tab") { tab = .lead }
        if let i = args.firstIndex(of: "--lead-task"), i + 1 < args.count { open(.task(args[i + 1])) }
        // A draft is typed whether or not the Mac answers (an offline draft is the point of it).
        if let i = args.firstIndex(of: "--lead-draft"), i + 1 < args.count { draft = args[i + 1]; flushSave() }
        if let i = args.firstIndex(of: "--lead-send"), i + 1 < args.count { debugSend = args[i + 1] }
        debugShowThreads = args.contains("--lead-threads")
        #endif
    }

    #if DEBUG
    @ObservationIgnored private var debugSend: String?
    /// DEBUG only: open the thread switcher once (`--lead-threads`).
    @ObservationIgnored var debugShowThreads = false

    private func applyDebugActions() {
        if let text = debugSend, canSendNow { debugSend = nil; draft = text; send() }
    }
    #endif

    // MARK: What the screen reads

    var draft: String {
        get { book.drafts[thread.key] ?? "" }
        set {
            ensureBook()
            book.setDraft(newValue, for: thread.key)
            if notice != nil { notice = nil }
            scheduleSave()
        }
    }

    /// The keys this thread answers to (the one asked and, for a task, the Mac's root key).
    private var threadKeys: Set<String> { Set([thread.key, chat?.key].compactMap { $0 }) }

    var timeline: [ChatTimelineItem] {
        ChatTimeline.merge(chat: chat, outbox: book.outbox, threadKeys: threadKeys)
    }

    var recents: [ChatRecentThread] { book.recents.filter { $0.thread != .lead } }

    /// Whether a tap on Send goes out now (the Mac is connected and takes messages in this thread).
    var canSendNow: Bool {
        guard let app, app.canRunActions, phase != .notApprover, phase != .unsupported else { return false }
        return chat?.canSend ?? false
    }

    /// The line under the composer when Send is off, or nil.
    var composerCaption: String? {
        guard let app else { return nil }
        if app.isOffline || (!app.isDemoMode && app.connection != .connected) {
            return draft.isEmpty ? "Your Mac can't be reached. You can write a draft." : "Draft — tap Send when your Mac is back"
        }
        if let problem = chat?.problem, chat?.canSend == false { return problem }
        return nil
    }

    var handoffURL: URL? {
        guard let app, !app.isDemoMode else { return nil }
        return CompanionHandoff.chatURL(consoleUrl: app.consoleUrl, thread: chat?.thread.thread ?? thread)
    }

    // MARK: Navigation

    /// Shows a thread in the Lead tab (from the inbox, a task's Ask Lead, or the switcher).
    func open(_ target: ChatThread, title: String? = nil) {
        ensureBook()
        tab = .lead
        let resolvedTitle = title ?? (target == .lead ? "Lead" : book.recents.first { $0.thread == target }?.title ?? target.taskId ?? "Task")
        if target != .lead { book.noteOpened(target, title: resolvedTitle, at: Date()); scheduleSave() }
        guard target != thread || chat == nil else { return }
        readGate.invalidate()
        thread = target
        threadTitle = resolvedTitle
        stream.switchThread(to: target.key)
        live = nil
        tokenTurn = nil
        notice = nil
        showCached()
        if visible { restart() }
    }

    func appear() {
        ensureBook()
        visible = true
        if chat == nil { showCached() }
        restart()
    }

    func disappear() {
        visible = false
        stopWatch()
    }

    /// Foreground: read again and watch (when on screen); resume ambiguous sends.
    func foreground() {
        ensureBook()
        if visible { restart() }
        scheduleRetries()
    }

    /// Background: the socket closes; stop watching (what's shown stays).
    func background() {
        stopWatch()
        retryTask?.cancel()
        retryTask = nil
        flushSave()
    }

    /// The connection changed (reconnected, went offline).
    func connectionChanged() {
        guard let app else { return }
        if app.canRunActions {
            if visible { restart() }
            scheduleRetries()
        } else if chat != nil {
            stale = true
        }
    }

    /// The pairing went (removed, refused, damaged): drafts, sends and cached conversations are wiped.
    func forget() {
        stopWatch()
        retryTask?.cancel()
        retryTask = nil
        saveTask?.cancel()
        saveTask = nil
        store.deleteAll()
        readGate.invalidate()
        bookIdentity = nil
        book = CompanionChatBook(machineId: "", deviceId: "")
        chat = nil
        live = nil
        phase = .idle
        stale = false
        savedAt = nil
        notice = nil
        thread = .lead
        threadTitle = "Lead"
        stream = ChatStreamState(threadKey: "lead")
        tab = .work
        inFlight = []
    }

    // MARK: Reading and watching

    private func restart() {
        stopWatch()
        let gen = readGate.ticket()
        watchTask = Task { [weak self] in
            guard let self else { return }
            await self.refresh(gen: gen)
            await self.watchLoop(gen: gen)
        }
    }

    private func stopWatch() {
        watchTask?.cancel()
        watchTask = nil
    }

    /// Reads the shown thread again.
    func refresh() async {
        await refresh(gen: readGate.ticket())
    }

    private func refresh(gen: Int) async {
        guard let app else { return }
        ensureBook()
        if !app.isDemoMode, let features = app.macFeatures, !features.contains(ChatLimits.feature) {
            phase = .unsupported
            return
        }
        if chat == nil, phase != .loaded { phase = .loading }
        let target = thread
        do {
            let read = try await app.chatFetch { try await $0.chatRead(thread: target) }
            guard readGate.admits(gen) else { return }
            apply(read)
        } catch {
            guard readGate.admits(gen), !Task.isCancelled else { return }
            readFailed(error)
        }
    }

    private func apply(_ read: PhoneChat) {
        chat = read
        phase = .loaded
        stale = false
        savedAt = Date()
        if read.key != stream.threadKey { stream.adoptKey(read.key) }
        if case .task = thread, let title = read.thread.title, !title.isEmpty {
            threadTitle = title
            book.noteOpened(thread, title: title, at: Date())
        }
        // Sends the conversation now shows are done; the Mac's copy carries their state from here.
        let settled = ChatTimeline.settled(chat: read, outbox: book.outbox)
        if !settled.isEmpty { book.outbox.removeAll { settled.contains($0.key) } }
        if !read.busy {
            stream.clearLive()
            live = nil
        }
        book.cache(read, for: thread.key, at: Date())
        scheduleSave()
        // The Mac answered: sends whose outcome was unclear try again now (same keys), not only on the next foreground.
        scheduleRetries()
        #if DEBUG
        applyDebugActions()
        #endif
    }

    private func readFailed(_ error: Error) {
        if let rpc = error as? CompanionRPCError {
            if let refusal = ChatAccessRefusal.of(code: rpc.code) {
                refuse(refusal)
                return
            }
            if rpc.code == "route_not_allowed" {
                phase = .unsupported
                return
            }
        }
        if chat != nil {
            stale = true
            phase = .loaded
        } else {
            phase = .failed(loadFailureMessage(error))
        }
    }

    /// The Mac refused access (review round 2): the refused conversation leaves memory and disk under every key it is
    /// known by (`threadKeys`: the shown thread's by default, or a send's own thread captured when it was sent). When the
    /// refusal reaches the screen, every read and watch started before it is void and watching stops — a delayed read
    /// can't put it back, and an offline launch won't show it. A late send refusal for another thread leaves the screen be.
    private func refuse(_ refusal: ChatAccessRefusal, threadKeys submitted: Set<String>? = nil) {
        let refused = book.forget(refusal, threadKeys: submitted ?? threadKeys)
        errorCount += 1
        if refusal.affects(screenKeys: threadKeys, refused: refused) {
            readGate.invalidate()
            stopWatch()
            chat = nil
            live = nil
            stream.clearLive()
            tokenTurn = nil
            stale = false
            savedAt = nil
            phase = refusal == .notApprover ? .notApprover : .failed("This conversation isn't available to you any more.")
        }
        flushSave()
        // Retries carry on for other threads' sends; the refused thread's are Not sent now, so nothing retries there.
        scheduleRetries()
    }

    private func showCached() {
        if let cached = book.chats[thread.key] {
            chat = cached.chat
            savedAt = cached.savedAt
            stale = true
            phase = .loaded
        } else {
            chat = nil
            stale = false
            phase = .idle
        }
    }

    private func watchLoop(gen: Int) async {
        var polling = false
        while !Task.isCancelled, readGate.admits(gen), visible {
            guard let app else { return }
            guard app.canRunActions, phase == .loaded else {
                try? await Task.sleep(for: .seconds(3))
                continue
            }
            if polling {
                try? await Task.sleep(for: .seconds(4))
                guard !Task.isCancelled, readGate.admits(gen) else { return }
                await refresh(gen: gen)
                continue
            }
            let target = thread
            do {
                let records = try await app.chatFetch { try await $0.watchChat(thread: target) }
                stream.newStream()
                for try await record in records {
                    guard !Task.isCancelled, readGate.admits(gen) else { return }
                    handle(record, gen: gen)
                }
            } catch let error as CompanionRPCError where error.code == CompanionRPCError.tooManyStreams {
                // Both live views are open (a run is being watched too): read now and then instead.
                polling = true
                continue
            } catch let error as CompanionRPCError where ChatAccessRefusal.of(code: error.code) != nil {
                // The Mac ended or refused the watch because this account lost sight of the thread.
                if readGate.admits(gen) { refuse(ChatAccessRefusal.of(code: error.code)!) }
                return
            } catch let error as CompanionRPCError where error.code == ChatErrorCode.standingRevoked {
                stale = true
                return
            } catch {
                if Task.isCancelled || !readGate.admits(gen) { return }
            }
            // The stream ended (the Mac restarted it, the socket dropped): read again, then watch again.
            try? await Task.sleep(for: .seconds(2))
            guard !Task.isCancelled, readGate.admits(gen) else { return }
            await refresh(gen: gen)
        }
    }

    private func handle(_ record: ChatWatchRecord, gen: Int) {
        switch stream.apply(record) {
        case .ignored:
            return
        case .updated:
            live = stream.live
            if let live, !live.text.isEmpty, tokenTurn != live.turn {
                tokenTurn = live.turn
                firstTokenCount += 1
            }
            replyTick += 1
        case .reread:
            if let snapshot = stream.live { live = snapshot }
            Task { [weak self] in
                await self?.refresh(gen: gen)
                self?.replyTick += 1
            }
        }
    }

    // MARK: Sending

    /// The tap on Send: one new key, the bubble at once, then delivery.
    func send() {
        let text = draft.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !text.isEmpty, text.count <= ChatLimits.maxCharacters, canSendNow else { return }
        ensureBook()
        let entry = ChatOutboxEntry(key: UUID().uuidString.lowercased(), threadKey: chat?.key ?? thread.key, text: text, createdAt: Date())
        book.outbox.append(entry)
        book.setDraft("", for: thread.key)
        notice = nil
        sentCount += 1
        flushSave()
        replyTick += 1
        Task { await deliver(entry.key) }
    }

    /// Retry after a refusal: a new tap, so a new key (the refused one is never reused).
    func retry(_ key: String) {
        guard let index = book.outbox.firstIndex(where: { $0.key == key }), canSendNow else { return }
        let old = book.outbox.remove(at: index)
        let entry = ChatOutboxEntry(key: UUID().uuidString.lowercased(), threadKey: old.threadKey, text: old.text, createdAt: Date())
        book.outbox.append(entry)
        sentCount += 1
        flushSave()
        Task { await deliver(entry.key) }
    }

    /// Puts a refused message back in the composer to change it.
    func edit(_ key: String) {
        guard let index = book.outbox.firstIndex(where: { $0.key == key }) else { return }
        let old = book.outbox.remove(at: index)
        draft = old.text
        flushSave()
    }

    func remove(_ key: String) {
        book.outbox.removeAll { $0.key == key }
        flushSave()
    }

    private func deliver(_ key: String) async {
        guard let app, !inFlight.contains(key), let index = book.outbox.firstIndex(where: { $0.key == key }) else { return }
        let entry = book.outbox[index]
        guard entry.state == .sending else { return }
        inFlight.insert(key)
        defer { inFlight.remove(key) }
        book.outbox[index].attempts += 1
        let target = ChatThread(key: entry.threadKey) ?? thread
        do {
            let result = try await app.chatFetch { try await $0.chatSend(thread: target, text: entry.text, idempotencyKey: entry.key) }
            update(key) { $0.state = .saved(message: result.message, delivery: result.delivery) }
            if visible { await refresh() }
        } catch {
            // An authorization refusal on a send is a refusal of its thread (or of every thread, for a viewer): the same
            // cleanup as a read's, keyed by the thread this send was made in, never by whatever is on screen now.
            if let rpc = error as? CompanionRPCError, let refusal = ChatAccessRefusal.of(code: rpc.code) {
                update(key) { $0.state = .notSent(reason: rpc.message.isEmpty ? "This conversation isn't available to you any more." : rpc.message) }
                refuse(refusal, threadKeys: [entry.threadKey, target.key])
                return
            }
            switch Self.verdict(error) {
            case .ambiguous:
                // Maybe it reached the Mac: try again with the same key (the Mac answers a repeat with the same message).
                scheduleRetries()
            case .conflict:
                update(key) { $0.state = .unconfirmed }
                errorCount += 1
            case .refused(let reason):
                update(key) { $0.state = .notSent(reason: reason) }
                errorCount += 1
            }
        }
        flushSave()
    }

    private func update(_ key: String, _ change: (inout ChatOutboxEntry) -> Void) {
        guard let index = book.outbox.firstIndex(where: { $0.key == key }) else { return }
        change(&book.outbox[index])
    }

    enum SendVerdict: Equatable {
        case ambiguous
        case conflict
        case refused(String)
    }

    /// Whether a failed send may have reached the Mac (retry with the same key) or was refused (final for this key).
    static func verdict(_ error: Error) -> SendVerdict {
        if let rpc = error as? CompanionRPCError {
            switch rpc.code {
            case ChatErrorCode.keyConflict:
                return .conflict
            case CompanionRPCError.deadlineExceeded, CompanionRPCError.invalidResponse, "handler_error", "memory_limit":
                return .ambiguous
            default:
                return .refused(rpc.message.isEmpty ? "Your Mac didn't take this message." : rpc.message)
            }
        }
        return .ambiguous
    }

    /// Retries ambiguous sends with their own keys while the Mac is reachable and the 24 hours haven't passed.
    private func scheduleRetries() {
        guard retryTask == nil else { return }
        retryTask = Task { [weak self] in
            defer { self?.retryTask = nil }
            while let self, !Task.isCancelled {
                self.book.expireRetries(now: Date())
                let waiting = self.book.outbox.filter { $0.state == .sending && !self.inFlight.contains($0.key) }
                guard let next = waiting.first else { self.flushSave(); return }
                guard self.app?.canRunActions == true else { return }
                try? await Task.sleep(for: .seconds(ChatOutboxEntry.retryDelay(attempt: max(next.attempts, 1))))
                guard !Task.isCancelled else { return }
                await self.deliver(next.key)
            }
        }
    }

    // MARK: Keeping the book

    /// The book for the current pairing (or an in-memory one in the demo), loaded once per pairing.
    private func ensureBook() {
        guard let app else { return }
        let identity: String? = app.isDemoMode ? "demo" : app.pairedRecord.map { "\($0.machineId)\u{0}\($0.deviceId)" }
        guard identity != bookIdentity else { return }
        let switching = bookIdentity != nil
        bookIdentity = identity
        if switching {
            // Another pairing (or the demo) took over: nothing of the old one stays on screen.
            readGate.invalidate()
            chat = nil
            live = nil
            phase = .idle
            stale = false
            thread = .lead
            threadTitle = "Lead"
            stream = ChatStreamState(threadKey: "lead")
        }
        if app.isDemoMode {
            book = CompanionChatBook(machineId: "demo", deviceId: "demo")
        } else if let record = app.pairedRecord {
            book = store.load(machineId: record.machineId, deviceId: record.deviceId)
            book.expireRetries(now: Date())
        } else {
            book = CompanionChatBook(machineId: "", deviceId: "")
        }
    }

    private func scheduleSave() {
        saveTask?.cancel()
        saveTask = Task { [weak self] in
            try? await Task.sleep(for: .milliseconds(600))
            guard !Task.isCancelled else { return }
            self?.flushSave()
        }
    }

    private func flushSave() {
        saveTask?.cancel()
        saveTask = nil
        guard bookIdentity != nil, bookIdentity != "demo", !book.machineId.isEmpty else { return }
        try? store.save(book)
    }
}
