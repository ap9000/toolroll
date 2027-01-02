import struct ToolrollShared.LeadPin
import enum ToolrollShared.SendSetup
import Foundation
import Observation
import os
import SwiftUI
import UIKit
import ToolrollCompanionCore
import struct ToolrollShared.LiveShelfModel
import enum ToolrollShared.ChatReplyWords
import enum ToolrollShared.LeadWorkPart
import class ToolrollShared.ScrollPauseGate

enum RootTab: String, Hashable {
    case work = "For you"
    case lead = "Lead"
    case threads = "Threads"
    case roadmap = "Roadmap"
}

enum ThreadPage: Hashable {
    case direct(String)
    case route(Route)
}

/// The Lead tab: one conversation on screen (the central thread, a project or a task), its live reply, and this phone's sends.
///
/// Rules it keeps:
/// - Nothing is sent without a tap. A message typed while the Mac can't be reached stays a draft ("Draft — tap Send when
///   your Mac is back"); it is never queued (threat model invariant 8).
/// - A tap makes one idempotency key. A send whose outcome is ambiguous (the connection dropped mid-call, no answer in
///   time) is retried automatically with that same key, for at most 24 hours; after that it reads "Couldn't confirm —
///   check the conversation". A refusal is final for that key; Retry is a new tap with a new key.
/// - Drafts, sends and the last conversation read are kept per pairing and wiped when the pairing goes.
/// - Attachments are prepared on the phone (photos re-encoded and stripped, PDFs' first pages rendered) and uploaded in
///   the background as soon as they're added, two at a time; Send waits until each is on the Mac. An upload keeps one
///   idempotency key for every retry, so a dropped connection resumes where the Mac got to.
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

    private static let signposter = OSSignposter(subsystem: "dev.toolroll.ios", category: "Snapshot")

    @ObservationIgnored private weak var app: CompanionAppState?
    @ObservationIgnored private let store = CompanionChatBookStore.standard()
    @ObservationIgnored private let threadSnapshotStore = CompanionThreadSnapshotStore.standard()
    @ObservationIgnored private var threadSnapshot: CompanionThreadSnapshot?
    @ObservationIgnored private var threadSnapshotRevision: UInt64 = 0
    @ObservationIgnored private var threadSnapshotSaveTask: Task<Void, Never>?
    @ObservationIgnored private var directAccess = DirectChatAccessCoordinator()

    var tab: RootTab = .work {
        didSet { if tab != oldValue { flushPendingDraft() } }
    }
    var direct = DirectChat.Selection()
    var usesTabs = false
    var threadPath: [ThreadPage] = [] {
        didSet { if threadPath != oldValue { flushPendingDraft() } }
    }
    var returnTab: RootTab = .threads
    var lastThread: ThreadPage?
    @ObservationIgnored private var liveDetail: DirectChatSummary?
    @ObservationIgnored private var shelfIndex: [String: DirectChatSummary] = [:]
    @ObservationIgnored let directListBox = DirectListBox()
    private(set) var shelfChats: [String: LiveShelfModel.Lane] = [:]
    /// Structural layout list for `WorkInboxView` and `ThreadsView`: updates only when thread
    /// membership, ordering, `readOnly`, or status/bucket changes, never on live activity text ticks.
    var directLayoutList: [DirectChatSummary]? { directListBox.layoutList }
    func directItemBox(_ id: String) -> DirectChatItemBox { directListBox.itemBox(id) }
    var directList: [DirectChatSummary]? {
        didSet {
            shelfIndex = Dictionary((directList ?? []).map { ($0.id, $0) }, uniquingKeysWith: { first, _ in first })
            let lanes = shelfIndex.compactMapValues { $0.shelfLane(detail: liveDetail) }
            if shelfChats != lanes { shelfChats = lanes }
        }
    }

    func shelfLanes(asking: Set<String>) -> [LiveShelfModel.Lane] {
        var lanes = shelfChats
        for id in asking {
            if let chat = shelfIndex[id] { lanes[id] = chat.shelfLane(turboPending: true) }
        }
        return Array(lanes.values)
    }
    private(set) var directListStale = false
    private(set) var directListSavedAt: Date?
    /// Incremented ONLY when an authoritative `chat.direct.list` succeeds so refused screens can detect genuine
    /// access restoration.
    private(set) var directListRevision: UInt64 = 0
    /// Bumped whenever Direct Chat access is revoked, a thread is refused, or a cached Direct Chat disappears from the
    /// Mac's list, prompting open screens to clear invalidated data immediately (never used as a retry trigger).
    private(set) var directAccessGeneration: UInt64 = 0
    private(set) var lastDirectAccessEvent: DirectAccessEvent?
    var directFailure: String?
    var reloadThreads = 0

    /// What a chat's message box is waiting for or was told. It outlives the screen: an answer may come after someone left.
    @MainActor @Observable final class DirectBox {
        let secrets = ChatSecrets()
        var error: String?
        var busy = false
        /// Bumped when your message has gone: the chat scrolls to it, unless you are reading further up.
        var sent = 0
    }
    @ObservationIgnored private var directBoxes: [String: DirectBox] = [:]

    func directBox(_ id: String) -> DirectBox {
        if let known = directBoxes[id] { return known }
        let new = DirectBox()
        directBoxes[id] = new
        return new
    }

    func openThread(_ page: ThreadPage, from origin: RootTab) {
        SystemRouter.shared.cancelAlert()
        direct.openLead()
        returnTab = origin
        lastThread = page
        threadPath = [page]
        tab = .threads
    }

    func selectTab(_ target: RootTab) {
        SystemRouter.shared.cancelAlert()
        if target == .threads && tab == .threads {
            showThreadList()
            return
        }
        direct.openLead()
        if target == .threads, threadPath.isEmpty, let lastThread {
            returnTab = .threads
            threadPath = [lastThread]
        }
        tab = target
    }

    func showThreadList() {
        SystemRouter.shared.cancelAlert()
        direct.openLead()
        returnTab = .threads
        lastThread = nil
        threadPath = []
        tab = .threads
    }

    func setThreadPath(_ path: [ThreadPage]) {
        if path != threadPath { SystemRouter.shared.cancelAlert() }
        let popped = path.isEmpty && !threadPath.isEmpty
        threadPath = path
        guard popped else { return }
        if returnTab == .threads { lastThread = nil }
        else if tab == .threads { tab = returnTab }
        returnTab = .threads
    }

    private func syncDirectAccessState() {
        let nextList = directAccess.directList
        _ = directListBox.apply(nextList)
        let listChanged = directList != nextList
        if listChanged { directList = nextList }
        if let liveDetail, shelfIndex[liveDetail.id] == nil { self.liveDetail = nil }
        if directListStale != directAccess.directListStale {
            directListStale = directAccess.directListStale
        }
        if listChanged || directListSavedAt == nil || directAccess.directListSavedAt == nil {
            if directListSavedAt != directAccess.directListSavedAt {
                directListSavedAt = directAccess.directListSavedAt
            }
        }
        if directListRevision != directAccess.directListRevision {
            directListRevision = directAccess.directListRevision
        }
        if directAccessGeneration != directAccess.accessGeneration {
            directAccessGeneration = directAccess.accessGeneration
        }
        if lastDirectAccessEvent != directAccess.lastEvent {
            lastDirectAccessEvent = directAccess.lastEvent
        }
    }

    private func claimThreadSnapshotRevision() {
        guard let snapshot = threadSnapshot, !snapshot.machineId.isEmpty, !snapshot.deviceId.isEmpty else { return }
        threadSnapshotRevision = threadSnapshotStore.nextRevision(machineId: snapshot.machineId, deviceId: snapshot.deviceId)
    }

    private func resetThreads() {
        directBoxes = [:]
        directListBox.reset()
        direct.openLead()
        directAccess.reset()
        syncDirectAccessState()
        directFailure = nil
        threadPath = []
        lastThread = nil
        returnTab = .threads
    }

    func beginDirectRead() -> Int {
        directAccess.beginThreadRead()
    }

    func admitsDirectRead(_ ticket: Int) -> Bool {
        directAccess.admitsThreadRead(ticket)
    }

    func readDirectList(pushed: Bool = false) async {
        guard let app else { return }
        await app.directReads.request(pushed: pushed) { [weak self] in await self?.fetchDirectList() }.value
    }

    private func fetchDirectList() async {
        guard let app, !app.isTerminal, let scope = app.chatScope else { return }
        ensureBook()
        let ticket = fence.ticket()
        if app.isDemoMode {
            let list = (try? await app.chatFetch(scope: scope) { try await $0.directList() }) ?? []
            guard !Task.isCancelled, scope == app.chatScope, fence.admits(ticket) else { return }
            directAccess.setDemoList(list)
            syncDirectAccessState()
            directFailure = nil
            return
        }
        guard app.connection == .connected else {
            if directAccess.directList != nil {
                directAccess.directListStale = true
                directListStale = true
            }
            if !app.isOffline { app.startBackgroundReconnect() }
            return
        }
        guard app.macFeatures?.contains(DirectChat.feature) == true else {
            _ = purgeDirectAccess(.allDirect, ticket: ticket, scope: scope)
            return
        }
        let readTicket = directAccess.beginListRead()
        let holdScope = app.currentScrollScope
        do {
            let list = try await app.chatFetch(scope: scope) { try await $0.directList() }
            guard !Task.isCancelled, scope == app.chatScope,
                  directAccess.acceptListRead(readTicket, pairingTicket: ticket, fence: fence) else { return }
            let now = self.now()
            let immediate = directAccess.listRequiresImmediateApply(list, persisted: threadSnapshot)
            let finishApply: @MainActor () -> Void = { [weak self] in
                guard let self, let app = self.app, scope == app.chatScope, self.fence.admits(ticket) else { return }
                let runBody = {
                    let applied = self.directAccess.applyAcceptedList(
                        list,
                        ticket: readTicket,
                        pairingTicket: ticket,
                        fence: self.fence,
                        at: now,
                        persisted: &self.threadSnapshot
                    )
                    guard applied.applied else { return }
                    if self.threadSnapshot != nil { self.claimThreadSnapshotRevision() }
                    for id in applied.vanishedIDs {
                        ChatMarkdownCache.shared.removeAll(messageIdPrefix: "direct:\(id):")
                    }
                    self.syncDirectAccessState()
                    if self.directFailure != nil { self.directFailure = nil }
                    if !applied.vanishedIDs.isEmpty {
                        self.flushThreadSnapshotSave()
                    } else if self.threadSnapshot != nil {
                        self.scheduleThreadSnapshotSave()
                    }
                }
                #if DEBUG
                DebugScrollBenchMetrics.withSpan("directList.apply") { runBody() }
                #else
                runBody()
                #endif
            }
            if immediate {
                app.scrollGate.applyImmediately(clearingKey: "directList", finishApply)
            } else {
                app.scrollGate.applyOrDefer(key: "directList", scope: holdScope, finishApply)
            }
        } catch {
            guard !Task.isCancelled, scope == app.chatScope, fence.admits(ticket) else { return }
            let refusal = DirectAccessRefusal.of(error)
            guard directAccess.acceptsListFailure(readTicket, isRefusal: refusal != nil) else { return }
            app.scrollGate.dropDeferred(key: "directList")
            if let refusal {
                _ = purgeDirectAccess(refusal, ticket: ticket, scope: scope)
            } else if directAccess.directList != nil {
                directAccess.directListStale = true
                directListStale = true
                directFailure = nil
            } else {
                directFailure = loadFailureMessage(error)
            }
        }
    }

    /// Returns the cached message tail for a Direct Chat thread so cold open paints immediately before the relay connects.
    func cachedDirectSnapshot(for id: String) -> (snapshot: DirectSnapshot, savedAt: Date)? {
        ensureBook()
        return directAccess.cachedSnapshot(for: id, persisted: threadSnapshot)
    }

    /// Message previews stay in memory. Only list changes need a thread file write.
    func recordDirectSnapshot(
        _ snapshot: DirectSnapshot,
        readTicket: Int,
        pairingTicket: CompanionSessionFence.Ticket?,
        scope: String?
    ) {
        guard let app, !app.isDemoMode, bookIdentity != nil, bookIdentity != "demo",
              scope == app.chatScope, scope == bookIdentity else { return }
        let now = self.now()
        guard directAccess.recordSnapshot(
            snapshot,
            readTicket: readTicket,
            pairingTicket: pairingTicket,
            fence: fence,
            at: now,
            persisted: &threadSnapshot
        ) else { return }
        liveDetail = snapshot.chat
        let id = snapshot.chat.id
        if let chat = shelfIndex[id] {
            let lane = chat.shelfLane(detail: snapshot.chat)
            if shelfChats[id] != lane { shelfChats[id] = lane }
        }
    }

    /// The ONE refusal purge entry point for every Direct Chat RPC (`list`, `read`, `diff`, `send`, `stop`, `start`).
    /// Revalidates `ticket` and `scope` before touching state so a late error from another Mac can never purge the
    /// active Mac, and invalidates every outstanding list and read ticket even on an individual refusal.
    @discardableResult
    func purgeDirectAccess(
        _ refusal: DirectAccessRefusal,
        ticket: CompanionSessionFence.Ticket?,
        scope: String?
    ) -> Bool {
        guard let app, scope != nil, scope == app.chatScope, scope == bookIdentity,
              let result = directAccess.purge(
                  refusal,
                  pairingTicket: ticket,
                  fence: fence,
                  persisted: &threadSnapshot
              )
        else { return false }

        if threadSnapshot != nil { claimThreadSnapshotRevision() }
        app.scrollGate.dropDeferred(key: "directList")
        syncDirectAccessState()
        directFailure = nil

        switch result.markdownClear {
        case .all:
            ChatMarkdownCache.shared.clear()
        case .allDirect:
            ChatMarkdownCache.shared.removeAll(messageIdPrefix: "direct:")
        case .thread(let id):
            ChatMarkdownCache.shared.removeAll(messageIdPrefix: "direct:\(id):")
        }

        if result.shouldPurgeLeadNotApprover {
            refuse(.notApprover, purgeDirect: false)
        } else if result.shouldFlushSnapshot || threadSnapshotSaveTask != nil {
            flushThreadSnapshotSave()
        }
        return true
    }
    private(set) var thread: ChatThread = .lead { didSet { if thread != oldValue { rebuildTimeline() } } }
    private(set) var threadTitle = "Lead"
    private(set) var chat: PhoneChat? {
        didSet {
            rebuildTimeline()
            prewarmMarkdown()
            updateWatchdog()
        }
    }
    private(set) var phase: Phase = .idle
    /// What's shown is the last conversation read (the Mac can't be reached right now).
    private(set) var stale = false
    private(set) var savedAt: Date?
    /// The reply being written now, as the Mac last showed it.
    private(set) var live: ChatTurnSnapshot? {
        didSet {
            updateWatchdog()
            let active = live != nil && live?.done != true
            if isStreaming != active { isStreaming = active }
            let joined = Self.joinedParts(in: live)
            if joined != liveJoinedParts {
                liveJoinedParts = joined
                rebuildTimeline()
            }
        }
    }
    @ObservationIgnored private var liveJoinedParts: [LeadWorkPart] = []
    /// True while a reply is actively streaming (`live != nil && live?.done != true`). Observed by chrome/tabs so
    /// per-token `live` updates don't invalidate views that only care whether streaming is active.
    private(set) var isStreaming = false
    private(set) var book = CompanionChatBook(machineId: "", deviceId: "") {
        didSet {
            if book.outbox != oldValue.outbox {
                updatePins()
                rebuildTimeline()
            }
        }
    }
    /// Cached timeline and nearest prior prompt timestamps; rebuilt only when `chat`, `thread`, or `book.outbox` changes
    /// so composer keystrokes and streaming tokens never re-merge the full message list.
    private(set) var timeline: [ChatTimelineItem] = []
    private(set) var askedAtByMessageId: [Int: String] = [:]
    /// The message that began the newest answer asked for from this phone, and when it was sent. The conversation keeps it
    /// at the top with the answer growing below; one sent while an answer runs joins the end instead.
    private(set) var asked: (key: String, at: Date)?
    /// When the answer still waited for was asked, until the Mac says how it is doing: the live row counts from here.
    var askedSince: Date? {
        guard let asked else { return nil }
        for item in timeline.reversed() {
            switch item {
            case .pending(let entry) where entry.key == asked.key:
                switch entry.state {
                case .sending: return entry.attempts <= 1 ? asked.at : nil
                case .saved(_, let delivery): return delivery?.state == .waiting ? nil : asked.at
                case .notSent, .unconfirmed: return nil
                }
            case .message(let message) where message.key == asked.key:
                return [.saved, .replying].contains(message.delivery?.state) ? asked.at : nil
            case .message(let message) where message.role == .assistant && message.automatic != true:
                return nil
            default: continue
            }
        }
        return nil
    }
    /// An answer is on its way: the live row and Stop are on screen.
    var isWorking: Bool { !stale && (isStreaming || chat?.busy == true || askedSince != nil) }
    /// A refusal to show above the composer (cleared on the next edit or send).
    var notice: String?
    /// Cards currently being confirmed or dismissed on the Mac.
    private(set) var actingCards: Set<Int> = []
    // The question each tapped answer is for, until the Mac's next read says it's answered.
    private var answeredAsks: [String: Int] = [:]
    func answered(_ ask: ChatAsk) -> Bool { answeredAsks.values.contains(ask.turn) }
    /// The latest open, unanswered Lead question in this conversation, rendered in the docked QuestionDockTray.
    var activeAsk: ChatAsk? {
        for item in timeline.reversed() {
            if case .message(let message) = item, let ask = message.ask, ask.open, !answered(ask) {
                return ask
            }
        }
        return nil
    }
    /// Where "Back to Current Conversation" goes from an earlier conversation: the place it was opened from.
    private(set) var pastReturn: ChatThread = .lead
    /// This person's earlier conversations, newest first, as the Mac last listed them (plus one just moved there).
    private(set) var earlierConversations: [ChatEarlierConversation] = []
    /// The leads on this server (team.leads.v1), once read.
    private(set) var teamLeads: TeamLeadsRead?
    private(set) var pinnedLeads: [LeadPin] = []
    private(set) var leadLoadProblem: String?
    var domainLead: LeadPin?
    private var recentLeadIDs: [String] = []
    private(set) var changingPin = false

    var pinnedShortcuts: [LeadPin] {
        let available = pinnedLeads.filter { !$0.personal || personalThread(for: $0) != nil }
        let recent = recentLeadIDs.compactMap { id in available.first { $0.id == id } }
        return recent + available.filter { !recentLeadIDs.contains($0.id) }
    }

    func pickLead(_ pin: LeadPin) {
        guard app?.chatScope == bookIdentity else { return }
        recentLeadIDs.removeAll { $0 == pin.id }
        recentLeadIDs.insert(pin.id, at: 0)
        if let thread = personalThread(for: pin) {
            domainLead = nil
            if thread != self.thread { open(thread) }
        } else if !pin.personal { domainLead = pin }
    }

    func domainDraft(_ id: String, scope: String) -> Binding<String> {
        let key = "domain:" + id
        return Binding(get: { self.bookIdentity == scope ? self.book.drafts[key] ?? "" : "" }, set: { value in
            guard self.bookIdentity == scope, self.app?.chatScope == scope else { return }
            self.saveDraft { $0.setDraft(value, for: key) }
        })
    }

    func changePin(_ pin: LeadPin, pinned: Bool, scope: String?) async {
        guard !changingPin, let app, let scope, scope == bookIdentity else { return }
        changingPin = true
        let key = UUID().uuidString.lowercased()
        defer { if scope == bookIdentity { changingPin = false } }
        do {
            let pins = try await app.chatFetch(scope: scope) {
                try await $0.setLeadPin(leadId: pin.id, pinned: pinned, idempotencyKey: key)
            }
            guard scope == bookIdentity else { return }
            leadRead &+= 1
            pinnedLeads = pins.pins
            leadLoadProblem = nil
        } catch {
            guard scope == bookIdentity else { return }
            leadLoadProblem = (error as? CompanionRPCError)?.message ?? "Couldn’t update pinned Leads"
        }
    }
    @ObservationIgnored private var leadRead = 0

    func personalThread(for pin: LeadPin) -> ChatThread? {
        guard pin.personal else { return nil }
        if chat?.leadId == pin.id && !thread.isPast { return thread }
        return book.chats.values.first { $0.chat.leadId == pin.id && $0.chat.thread.thread?.isPast == false }?.chat.thread.thread
    }
    /// A refusal to show as an alert (New Conversation while a reply runs).
    var alert: String?
    /// The conversation New Conversation just moved to Earlier, listed here until the Mac lists it too.
    @ObservationIgnored private var justMoved: Int?

    // Haptic triggers.
    private(set) var sentCount = 0
    /// Bumped when you send or retry a message (never for a card): the conversation scrolls to it.
    private(set) var messageTick = 0
    private(set) var firstTokenCount = 0
    private(set) var errorCount = 0
    /// Bumped when new reply content arrives (the view scrolls or shows "New reply").
    private(set) var replyTick = 0

    @ObservationIgnored private var bookIdentity: String?
    @ObservationIgnored private var stream = ChatStreamState(threadKey: "lead")
    @ObservationIgnored private var watchTask: Task<Void, Never>?
    @ObservationIgnored private var retryTask: Task<Void, Never>?
    private let now: () -> Date
    private let sleep: @Sendable (Duration) async throws -> Void

    init(now: @escaping () -> Date = { .now },
         sleep: @escaping @Sendable (Duration) async throws -> Void = { try await Task.sleep(for: $0) }) {
        self.now = now
        self.sleep = sleep
    }

    @ObservationIgnored private var saveTask: Task<Void, Never>?
    // A protected file may be unavailable during a switch. Keep only what could go to disk.
    @ObservationIgnored private var failedSaves: [String: (book: CompanionChatBook, revision: UInt64)] = [:]
    @ObservationIgnored private var prewarmTask: Task<Void, Never>?
    @ObservationIgnored private var inFlight: Set<String> = []
    @ObservationIgnored private var lifetime = ChatWatchLifetime()
    @ObservationIgnored private var freshness = ChatWatchFreshness()
    @ObservationIgnored private var watchdog: Task<Void, Never>?
    private var visible: Bool { lifetime.active }
    @ObservationIgnored private var tokenTurn: Int?
    /// Invalidated whenever the shown thread changes or the Mac refuses access: anything started before is discarded.
    @ObservationIgnored private var readGate = ChatReadGate()

    /// The conversation's images and files, read from the Mac (and this phone's own sends, known at once).
    let attachmentLoader = ChatAttachmentLoader()
    /// Files waiting in the composer, by thread.
    private(set) var composerFiles: [String: [ComposerAttachment]] = [:] {
        didSet { updatePins() }
    }

    private func updatePins() {
        let draft = composerFiles.values.joined().compactMap { $0.uploaded?.id }
        attachmentLoader.pinUnsent(Set(book.outbox.flatMap(\.attachmentIds)).union(draft))
    }
    @ObservationIgnored private var uploadTasks: [UUID: Task<Void, Never>] = [:]
    /// Per Mac (book scope): the upload ids each composer file began, and cancellations that Mac hasn't confirmed yet.
    /// An upload is only ever cancelled on the Mac it was begun on.
    @ObservationIgnored private var cancellers: [String: ChatUploadCanceller] = [:]
    /// Which book is current, and since when: every send, upload and drop takes a ticket and checks it after each await.
    @ObservationIgnored private var fence = CompanionSessionFence()
    @ObservationIgnored private let uploadGate = ChatUploadGate(limit: ChatAttachmentLimits.concurrentUploads)

    private func canceller(_ scope: String?) -> ChatUploadCanceller? {
        guard let scope else { return nil }
        if let existing = cancellers[scope] { return existing }
        let made = ChatUploadCanceller()
        cancellers[scope] = made
        return made
    }

    /// A ticket for the book on screen now (a drop, a send, an upload).
    func ticket() -> CompanionSessionFence.Ticket? { fence.ticket() }

    /// Whether `ticket` is for the book on screen now, in the same generation.
    func admits(_ ticket: CompanionSessionFence.Ticket?) -> Bool { fence.admits(ticket) }

    /// Who a picker, the camera or a Quick Look read was opened for: this book (Mac) and this thread.
    struct AttachOwner: Equatable {
        let ticket: CompanionSessionFence.Ticket?
        let thread: ChatThread
    }

    func attachOwner() -> AttachOwner { AttachOwner(ticket: fence.ticket(), thread: thread) }

    /// Still the same book, generation and thread as when `owner` was taken.
    func owns(_ owner: AttachOwner?) -> Bool {
        guard let owner else { return false }
        return fence.admits(owner.ticket) && thread == owner.thread
    }

    func attach(_ app: CompanionAppState, restored: CompanionLaunchSnapshot? = nil) {
        self.app = app
        attachmentLoader.attach(app)
        guard app.launchRestore == nil else { return }
        ensureBook(restored: restored)
        #if DEBUG
        // DEBUG only, for screenshots: `--lead-tab` opens the Lead tab; `--lead-task <id>` a task's thread;
        // `--lead-draft <text>` fills the composer; `--lead-send <text>` sends it once the conversation has loaded.
        let args = ProcessInfo.processInfo.arguments
        if args.contains("--lead-tab") { tab = .lead }
        app.demoShelfSeen = args.contains("--shelf-seen")
        if let i = args.firstIndex(of: "--lead-task"), i + 1 < args.count { open(.task(args[i + 1])) }
        // `--lead-past <id>`: an earlier conversation, read only; `--lead-new-lead`: the New Lead sheet once.
        if let i = args.firstIndex(of: "--lead-past"), i + 1 < args.count, let id = Int(args[i + 1]) { open(.past(id), title: "Earlier conversation") }
        debugShowNewLead = args.contains("--lead-new-lead")
        // A draft is typed whether or not the Mac answers (an offline draft is the point of it).
        if let i = args.firstIndex(of: "--lead-draft"), i + 1 < args.count { draft = args[i + 1]; flushSave() }
        if let i = args.firstIndex(of: "--lead-send"), i + 1 < args.count { debugSend = args[i + 1] }
        // `--lead-card-act <card id>`: tap that card's primary act once the conversation has loaded (an approval card opens
        // its sheet; `--lead-card-confirm` then taps the sheet's button). `--lead-scroll-message <id>`: scroll it to the top.
        if let i = args.firstIndex(of: "--lead-card-act"), i + 1 < args.count { debugCardAct = Int(args[i + 1]) }
        debugCardConfirm = args.contains("--lead-card-confirm")
        if let i = args.firstIndex(of: "--lead-scroll-message"), i + 1 < args.count { debugScrollPending = "m\(args[i + 1])" }
        debugShowThreads = args.contains("--lead-threads")
        // `--lead-attach <path>` (repeatable): a file from this Mac's disk, through the same preparation and upload.
        var index = 0
        while let found = args[index...].firstIndex(of: "--lead-attach"), found + 1 < args.count {
            debugAttach.append(args[found + 1])
            index = found + 2
        }
        debugOpenImage = args.contains("--lead-open-image")
        debugOpenFile = args.contains("--lead-open-file")
        #endif
    }

    #if DEBUG
    @ObservationIgnored private var debugSend: String?
    @ObservationIgnored private var debugAttach: [String] = []
    /// DEBUG only: open the thread switcher once (`--lead-threads`).
    @ObservationIgnored var debugShowThreads = false
    /// DEBUG only: open the New Lead sheet once (`--lead-new-lead`).
    @ObservationIgnored var debugShowNewLead = false
    /// DEBUG only: open the conversation's first image full screen (`--lead-open-image`) or first file (`--lead-open-file`).
    @ObservationIgnored var debugOpenImage = false
    @ObservationIgnored var debugOpenFile = false

    @ObservationIgnored private var debugCardAct: Int?
    @ObservationIgnored private var debugCardConfirm = false
    @ObservationIgnored private var debugScrollPending: String?
    /// DEBUG only: the row the screen scrolls to the top (`--lead-scroll-message`).
    private(set) var debugScrollTarget: String?

    private func applyDebugActions() {
        if let target = debugScrollPending, chat != nil {
            debugScrollPending = nil
            Task { [weak self] in
                try? await Task.sleep(for: .seconds(2.5))
                self?.debugScrollTarget = target
            }
        }
        if let id = debugCardAct, let card = chat?.messages.flatMap(\.cards).first(where: { $0.id == id }), canActOnCards {
            debugCardAct = nil
            if card.approval != nil {
                approve(card)
                if debugCardConfirm {
                    Task { [weak self] in
                        try? await Task.sleep(for: .seconds(1.5))
                        self?.confirmPendingApproval()
                    }
                }
            } else {
                confirmCard(id)
            }
        }
        if !debugAttach.isEmpty, canSendNow {
            let paths = debugAttach
            debugAttach = []
            let urls = paths.map { URL(fileURLWithPath: $0) }
            let images = urls.filter { ["jpg", "jpeg", "png", "heic"].contains($0.pathExtension.lowercased()) }
            addPhotos(images.compactMap { url in (try? Data(contentsOf: url)).map { ($0, url.lastPathComponent) } })
            addFiles(urls.filter { !images.contains($0) })
        }
        if let text = debugSend, canSendNow, debugAttach.isEmpty, attachmentsReady { debugSend = nil; draft = text; send() }
        else if debugSend != nil, !attachments.isEmpty {
            Task { [weak self] in
                try? await Task.sleep(for: .milliseconds(500))
                self?.applyDebugActions()
            }
        }
    }
    #endif

    // MARK: What the screen reads

    var homeDraft: String {
        get { book.homeDraft ?? "" }
        set {
            ensureBook()
            saveDraft { $0.homeDraft = newValue.isEmpty ? nil : newValue }
        }
    }

    func prepareHomeDraft() { ensureBook() }

    func askFromHome(_ draft: String, setup: SendSetup? = nil) async -> String? {
        ensureBook()
        let words = draft.trimmingCharacters(in: .whitespacesAndNewlines)
        guard app?.canRunActions == true, !words.isEmpty else { return "Offline. Draft not sent." }
        guard words.count <= ChatLimits.maxCharacters else { return "Shorten your message to 2,000 characters." }
        guard phase != .notApprover && phase != .unsupported,
              thread != .lead || (chat?.canSend != false && !stale) else { return "Lead can’t receive messages right now." }
        let target = ChatThread.lead.key
        let pending = book.outbox.last { $0.threadKey == target && $0.text == words && $0.attachmentIds.isEmpty }
        if pending?.state == .unconfirmed { return "Check delivery in Lead before sending again." }
        if let pending, pending.state == .sending, pending.setup != setup { return "Check delivery in Lead before changing the plan." }
        let retry = pending?.state == .sending ? pending : nil
        let entry = retry ?? ChatOutboxEntry(key: UUID().uuidString.lowercased(), threadKey: target,
                                               text: words, createdAt: now(), attachments: [], setup: setup)
        if retry == nil { book.send(entry) }
        let ticket = fence.ticket()
        var saved: ChatOutboxEntry.State?
        if let attempt = beginDelivery(entry.key) { await deliver(attempt) { saved = $0 } }
        guard fence.admits(ticket) else { return "The connection changed. Check Lead." }
        switch saved ?? book.outbox.first(where: { $0.key == entry.key })?.state {
        case .notSent(let reason): return reason
        case .saved(_, let delivery):
            if delivery?.state == .notSent || delivery?.state == .uncertain {
                return delivery?.detail ?? "Check delivery in Lead."
            }
            return nil
        default: return "Delivery hasn’t been confirmed. Check Lead."
        }
    }

    var draft: String {
        get { book.drafts[thread.key] ?? "" }
        set {
            ensureBook()
            appliedPageThread = nil
            if notice != nil { notice = nil }
            saveDraft { $0.setDraft(newValue, for: thread.key) }
        }
    }

    /// The keys this thread answers to (the one asked and, for a task, the Mac's root key).
    private var threadKeys: Set<String> { Set([thread.key, chat?.key].compactMap { $0 }) }

    private static func joinedParts(in live: ChatTurnSnapshot?) -> [LeadWorkPart] {
        (live?.workParts ?? []).filter {
            if case .message = $0 { return true }
            return false
        }
    }

    private func rebuildTimeline() {
        let next = ChatTimeline.merge(chat: chat, outbox: book.outbox, threadKeys: threadKeys, live: live)
        if next != timeline { timeline = next }
        var asked: [Int: String] = [:]
        var lastAsked: String?
        for item in next {
            if case .message(let message) = item {
                if message.role == .operatorRole { lastAsked = message.createdAt }
                else if let lastAsked { asked[message.id] = lastAsked }
            }
        }
        if asked != askedAtByMessageId { askedAtByMessageId = asked }
    }

    /// Pre-parses assistant Markdown blocks off the main thread, newest-first so visible rows hit cache on first render.
    private func prewarmMarkdown() {
        prewarmTask?.cancel()
        prewarmTask = nil
        guard let messages = chat?.messages, !messages.isEmpty else { return }
        let scope = thread.key
        let entries = messages.reversed().flatMap { Self.proseOf($0, scope: scope) }
        guard !entries.isEmpty else { return }
        prewarmTask = ChatMarkdownCache.shared.prewarm(entries)
    }

    /// Every text of a lead message that is drawn as Markdown, under the key its row reads.
    private static func proseOf(_ message: PhoneChatMessage, scope: String) -> [(messageId: String, text: String)] {
        guard message.role != .operatorRole else { return [] }
        let key = "\(scope):m\(message.id)"
        let said = (message.work?.parts ?? []).compactMap { part -> (messageId: String, text: String)? in
            if case .say(let id, let text, _) = part { return ("\(key):\(id)", text) }
            return nil
        }
        let body = ChatReplyWords.splitStoppedNotice(message.text).body
        return (body.isEmpty ? [] : [(key, body)]) + said
    }

    var recents: [ChatRecentThread] { book.recents.filter { $0.thread.taskId != nil } }

    // MARK: New conversation and earlier ones

    static let newConversationFeature = "chat.new.v1"
    static let teamLeadsFeature = "team.leads.v1"

    /// Whether New Conversation is offered here: the Mac starts one from the phone (the demo does too), and this isn't
    /// an earlier conversation already.
    var canStartNewConversation: Bool {
        guard let app, !thread.isPast else { return false }
        return app.isDemoMode || app.macFeatures?.contains(Self.newConversationFeature) == true
    }

    /// Whether "New Lead…" is offered: the server runs leads and this account may add one.
    var canAddLead: Bool { teamLeads?.canCreate == true && teamLeads?.projects.isEmpty == false }

    /// New Conversation: this place's conversation moves to Earlier (listed at once), and the screen starts empty.
    func startNewConversation() async {
        guard let app, canStartNewConversation else { return }
        let scope = bookIdentity, target = thread
        let firstWords = chat?.messages.first { $0.role == .operatorRole }?.text
        let place: String? = target == .lead ? nil : threadTitle
        do {
            let result = try await app.chatFetch(scope: scope) { try await $0.chatNew(thread: target) }
            guard bookIdentity == scope, target == thread else { return }
            if let id = result.past, !earlierConversations.contains(where: { $0.id == id }) {
                let line = (firstWords ?? "Conversation").split(whereSeparator: \.isNewline).first.map(String.init) ?? "Conversation"
                earlierConversations.insert(ChatEarlierConversation(id: id, title: String(line.prefix(60)), place: place,
                                                                    at: ISO8601DateFormatter().string(from: Date())), at: 0)
                justMoved = id
            }
            readGate.invalidate()
            chat = nil
            live = nil
            stream.clearLive()
            tokenTurn = nil
            if visible { restart() } else { await refresh() }
        } catch {
            guard bookIdentity == scope, target == thread else { return }
            alert = (error as? CompanionRPCError)?.message ?? "Couldn’t start a new conversation. Check your Mac and try again."
        }
    }

    /// Opens an earlier conversation, read only; Back returns to the place it was opened from.
    func openEarlier(_ conversation: ChatEarlierConversation) {
        if !thread.isPast { pastReturn = thread }
        open(.past(conversation.id), title: conversation.place ?? "Earlier conversation")
    }

    /// From an earlier conversation back to the current one where it was opened.
    func backToCurrent() {
        let target = pastReturn
        open(target, title: target == .lead ? "Lead" : book.recents.first { $0.thread == target }?.title)
    }

    /// Reads the leads on this server, when it runs them (team.leads.v1; the demo shows one).
    func loadTeamLeads() async {
        guard let app else { return }
        leadRead &+= 1
        let read = leadRead
        guard app.isDemoMode || app.macFeatures?.contains(Self.teamLeadsFeature) == true else {
            teamLeads = nil
            pinnedLeads = []
            leadLoadProblem = nil
            return
        }
        let scope = bookIdentity
        let team = try? await app.chatFetch(scope: scope) { try await $0.teamLeads() }
        guard bookIdentity == scope, leadRead == read, !Task.isCancelled else { return }
        teamLeads = team
        if app.usesDemoData {
            pinnedLeads = []
            leadLoadProblem = nil
            return
        }
        let pins = try? await app.chatFetch(scope: scope) { try await $0.leadPins() }
        guard bookIdentity == scope, leadRead == read, !Task.isCancelled else { return }
        pinnedLeads = pins?.pins ?? []
        leadLoadProblem = team == nil ? "Couldn’t load Leads" : pins == nil ? "Couldn’t load pinned Leads" : nil
    }

    func addLead(_ request: NewDomainLead, scope: String?) async throws -> LeadPin? {
        guard let app, let scope, scope == bookIdentity else { throw CompanionMacRoutingError.notActive }
        let created = try await app.chatFetch(scope: scope) { try await $0.createTeamLead(request) }
        guard scope == bookIdentity, created.ok, let id = created.leadId else { throw CompanionMacRoutingError.notActive }
        let starter = teamLeads?.starters?.first { $0.name == request.preset }
        if let prompt = starter?.firstRunPrompt { domainDraft(id, scope: scope).wrappedValue = prompt }
        await loadTeamLeads()
        guard scope == bookIdentity else { throw CompanionMacRoutingError.notActive }
        return app.usesDemoData ? nil : LeadPin(id: id, name: request.name)
    }

    // MARK: Attachments

    /// The files in the composer for the shown thread.
    var attachments: [ComposerAttachment] { composerFiles[thread.key] ?? [] }

    /// Whether the Mac takes attachments (its hello lists chat.attach.v1; the demo always does).
    var canAttach: Bool {
        guard let app else { return false }
        if app.isDemoMode { return true }
        return app.macFeatures?.contains(ChatLimits.attachFeature) == true
    }

    /// Single availability snapshot shared by Lead Chat controls (Send, Retry, Stop, Cards) and model guards.
    var actionAvailability: LeadChatAvailability {
        LeadChatAvailability(
            canRunActions: app?.canRunActions == true,
            stale: stale,
            blocked: phase == .notApprover || phase == .unsupported,
            chatCanSend: chat?.canSend ?? false,
            isStreaming: live != nil && live?.done != true,
            supportsChatCards: app?.supportsChatCards == true
        )
    }

    /// Whether the Mac supports inline card confirm & dismiss (`chat.cards.v1`) and the shown conversation is live.
    var canActOnCards: Bool { actionAvailability.canActOnCards }

    /// Whether Stop can cancel the currently streaming reply (controls and `stopTurn()` share this exact rule).
    var canStopTurn: Bool { actionAvailability.canStop }

    /// Whether Retry can resend a refused outbox message (controls and `retry(_:)` share this exact rule).
    var canRetry: Bool { actionAvailability.canRetry }

    func appendQuote(_ quote: String, task: String) {
        ensureBook()
        let key = ChatThread.task(task).key
        saveDraft { book in
            let draft = book.drafts[key] ?? ""
            book.setDraft(draft + (draft.isEmpty ? "" : "\n\n") + quote, for: key)
        }
    }

    func setDirectDraft(_ text: String, thread: String, quote: String? = nil, diff: DirectDiff? = nil) {
        ensureBook()
        saveDraft {
            $0.setDraft(text, for: "direct:" + thread)
            if let quote, let diff { $0.rememberQuote(quote, diff: diff, thread: thread) }
        }
    }

    func sendDirect(
        _ message: String,
        thread: String,
        scope: String?,
        pairingTicket: CompanionSessionFence.Ticket? = nil,
        asking: DirectChat.Asking? = nil,
        request: String? = nil,
        validateBeforeDispatch: @escaping @MainActor @Sendable () throws -> Void = {}
    ) async throws -> (reply: DirectChatStartedResponse, request: String) {
        guard let app, app.chatScope == scope, scope == bookIdentity else { throw CompanionMacRoutingError.notActive }
        let owner = cardOwner(app)
        if let pairingTicket, !fence.admits(pairingTicket) { throw CompanionMacRoutingError.notActive }
        let checkTicket = pairingTicket ?? owner.book
        try validateBeforeDispatch()
        let action = WorkAction.directSend(thread: thread, stamp: DirectChat.messageStamp(message))
        // The Mac's yes for a message with a key in it is for the request it was asked with.
        if let request { owner.keys.restore(action, key: request) }
        let sent: (reply: DirectChatStartedResponse, request: String)
        do {
            sent = try await unlockedWrite(action, app: app, owner: owner, ridesWindow: asking?.sendAnyway == nil || !app.supportsChangeSessions) { key in
                var signed = asking
                if let anyway = asking?.sendAnyway, let session = app.currentSession(owner.session) {
                    signed?.secretProof = try await app.secretProof("chat.direct.send", ["threadId": thread, "message": message, "sendAnyway": anyway], source: session.source)
                }
                let confirmed = signed
                // Revalidate right after any asynchronous passkey unlock or lock settlement, and again right before wire dispatch.
                try validateBeforeDispatch()
                let reply = try await app.chatFetch(scope: scope) { source in
                    try await MainActor.run { try validateBeforeDispatch() }
                    return try await source.directSend(thread, message: message, key: key, asking: confirmed)
                }
                return (reply, key)
            }
        } catch {
            // Revalidate pairing ownership before propagating any RPC error so a switched Mac cannot be purged.
            guard fence.admits(checkTicket), app.isCurrent(owner.session), app.chatScope == scope else {
                throw CompanionMacRoutingError.notActive
            }
            throw error
        }
        guard fence.admits(checkTicket), app.isCurrent(owner.session), app.chatScope == scope else {
            throw CompanionMacRoutingError.notActive
        }
        return sent
    }

    func confirmCard(_ cardId: Int) {
        guard let app, canActOnCards, !actingCards.contains(cardId) else { return }
        let card = chat?.messages.flatMap(\.cards).first { $0.id == cardId }
        let selection = direct.generation
        actingCards.insert(cardId)
        cardOutcomes[cardId] = nil
        notice = nil
        cardTapTick += 1
        // The card's Mac and book, taken at the tap: the confirm, any unlock it needs and its resend go to that Mac only,
        // under that Mac's key; its outcome shows only while that book is still on screen.
        let owner = cardOwner(app)
        Task { [weak self] in
            defer { self?.actingCards.remove(cardId) }
            do {
                if let stamp = card?.direct?.stamp, let self {
                    guard app.macFeatures?.contains(DirectChat.feature) == true else { return }
                    let scope = owner.scope
                    let action = WorkAction.directStart(card: cardId, stamp: stamp)
                    owner.keys.restore(action, key: DirectChat.cardKey(cardId, stamp: stamp))
                    let id = try await self.unlockedWrite(action, app: app, owner: owner, ridesWindow: true) { key in
                        try await app.chatFetch(scope: scope) { try await $0.directStart(card: cardId, stamp: stamp, key: key) }
                    }
                    guard self.fence.admits(owner.book), app.isCurrent(owner.session) else { return }
                    if self.usesTabs {
                        if self.tab == .lead && selection == self.direct.generation {
                            self.openThread(.direct(id), from: .lead)
                        }
                    } else { self.direct.started(id, at: selection) }
                    await self.refresh()
                    return
                }
                let res = try await self?.confirmOnce(cardId: cardId, app: app, owner: owner, ridesWindow: card?.needsUnlock == true)
                guard let self, self.fence.admits(owner.book) else { return }
                self.sentCount += 1
                self.finish(cardId, label: card?.label, outcome: .done(res?.said ?? "Confirmed."))
                await self.refresh()
                if let taskId = res?.task, !taskId.isEmpty, app.isCurrent(owner.session) || app.isDemoMode {
                    await app.loadInbox(.needsYou, quiet: true)
                    await app.loadInbox(.all, quiet: true)
                }
            } catch is CancellationError {
                guard let self, self.fence.admits(owner.book) else { return }
                await self.refresh()
            } catch {
                guard let self, self.fence.admits(owner.book) else { return }
                if card?.direct?.stamp != nil, let refusal = DirectAccessRefusal.of(error) {
                    _ = self.purgeDirectAccess(refusal, ticket: owner.book, scope: owner.scope)
                }
                self.finish(cardId, label: card?.label, outcome: .refused(Self.cardWords(error)))
                await self.refresh()
            }
        }
    }

    /// Who a card act belongs to: this book (Mac) and the Mac's session, and that Mac's keys.
    struct CardOwner {
        let book: CompanionSessionFence.Ticket?
        let scope: String?
        let session: MacSessions.Ticket?
        let keys: ActionKeyLedger<WorkAction>
    }

    private func cardOwner(_ app: CompanionAppState) -> CardOwner {
        CardOwner(book: fence.ticket(), scope: bookIdentity, session: app.sessionTicket(), keys: app.workKeys)
    }

    /// A confirm under this card's own key (one per act: an unclear answer is tried again with it, and the Mac replays
    /// what happened). If the Mac says this card needs approvals unlocked (a steer Resume), one passkey unlocks them, then
    /// the same tap, under the same key, goes once more.
    private func confirmOnce(cardId: Int, app: CompanionAppState, owner: CardOwner, ridesWindow: Bool) async throws -> ChatCardConfirmResult {
        let scope = owner.scope
        return try await unlockedWrite(.cardConfirm(card: cardId), app: app, owner: owner, ridesWindow: ridesWindow) { key in
            try await app.chatFetch(scope: scope) { try await $0.confirmChatCard(ChatCardActRequest(card: cardId, idempotencyKey: key)) }
        }
    }

    private func unlockedWrite<T: Sendable>(_ action: WorkAction, app: CompanionAppState, owner: CardOwner, ridesWindow: Bool,
                                             send: (String) async throws -> T) async throws -> T {
        try app.beginPhoneWrite()
        let asked = app.alwaysAsk, original = app.currentSession(owner.session)
        defer { app.finishPhoneWrite(original, ticket: owner.session, asked: asked) }
        let keys = owner.keys, key = keys.key(for: action)
        // A card that rides the approvals window (a steer Resume) waits for any lock owed to its Mac to be confirmed; if
        // it can't be, it doesn't ride the window: one live passkey first, for that Mac only.
        if ridesWindow, !app.isDemoMode {
            guard let session = app.currentSession(owner.session) else { throw CompanionMacRoutingError.notActive }
            if await app.needsUnlock(session) {
                guard app.currentSession(owner.session) === session else { throw CompanionMacRoutingError.notActive }
                try await app.unlockApprovalsNow(ticket: owner.session, session: session)
            }
        }
        do {
            return try await ActionRetry.run(action, keys: keys, work: send)
        } catch let rpc as CompanionRPCError where rpc.code == ApprovalCopy.stepUpRequired {
            keys.restore(action, key: key)
            do {
                if app.isDemoMode {
                    try await app.unlockApprovalsNow()
                } else {
                    // The unlock is for the card's own Mac, and only while it's still on screen.
                    guard let session = app.currentSession(owner.session) else { throw CompanionMacRoutingError.notActive }
                    try await app.unlockApprovalsNow(ticket: owner.session, session: session)
                }
            } catch {
                keys.settle(action, error: CancellationError())
                throw error
            }
            return try await ActionRetry.run(action, keys: keys, work: send)
        }
    }

    func dismissCard(_ cardId: Int) {
        guard let app, canActOnCards, !actingCards.contains(cardId) else { return }
        let card = chat?.messages.flatMap(\.cards).first { $0.id == cardId }
        actingCards.insert(cardId)
        cardOutcomes[cardId] = nil
        notice = nil
        cardTapTick += 1
        let owner = cardOwner(app), scope = owner.scope
        Task { [weak self] in
            defer { self?.actingCards.remove(cardId) }
            do {
                _ = try await ActionRetry.run(WorkAction.cardDismiss(card: cardId), keys: owner.keys) { key in
                    try await app.chatFetch(scope: scope) { try await $0.dismissChatCard(ChatCardActRequest(card: cardId, idempotencyKey: key)) }
                }
                guard let self, self.fence.admits(owner.book) else { return }
                self.sentCount += 1
                AccessibilityNotification.Announcement("\(card?.label ?? "Card"): dismissed").post()
                await self.refresh()
            } catch {
                guard let self, self.fence.admits(owner.book) else { return }
                if card?.direct?.stamp != nil, let refusal = DirectAccessRefusal.of(error) {
                    _ = self.purgeDirectAccess(refusal, ticket: owner.book, scope: owner.scope)
                }
                self.finish(cardId, label: card?.label, outcome: .refused(Self.cardWords(error)))
                await self.refresh()
            }
        }
    }

    // MARK: Approval cards (the passkey act bound to the card's own terms)

    /// The approval waiting for the person's tap on its sheet: the Mac's bound terms, checked against the card.
    private(set) var pendingApproval: PendingCardApproval?

    struct PendingCardApproval: Identifiable, Equatable {
        let card: PhoneChatCard
        var prepared: PreparedCardApproval?
        var problem: String?
        var working = false
        var id: Int { card.id }
    }

    /// Step one: ask the Mac for exactly this card's terms (and whether the window covers it), then show them.
    func approve(_ card: PhoneChatCard) {
        guard let app, let act = card.approval, card.state == "pending", app.canRunActions, pendingApproval == nil else { return }
        cardTapTick += 1
        pendingApproval = PendingCardApproval(card: card, prepared: nil, problem: nil, working: true)
        let book = fence.ticket()
        Task { [weak self] in
            do {
                let prepared = try await app.prepareCardApproval(card: card.id, act: act)
                // Another book (Mac) on screen now: this card's terms aren't shown there.
                guard let self, self.fence.admits(book), self.pendingApproval?.card.id == card.id else { return }
                self.pendingApproval?.prepared = prepared
                self.pendingApproval?.working = false
            } catch {
                guard let self, self.fence.admits(book), self.pendingApproval?.card.id == card.id else { return }
                self.pendingApproval?.problem = ApprovalCopy.failure(error, verb: act.intent.verb)?.message ?? Self.cardWords(error)
                self.pendingApproval?.working = false
            }
        }
    }

    /// Step two: the person's tap on the sheet. The card settles on the Mac once its exact proof exists.
    func confirmPendingApproval() {
        guard let app, let pending = pendingApproval, let prepared = pending.prepared, !pending.working else { return }
        pendingApproval?.working = true
        pendingApproval?.problem = nil
        // The card's Mac and book: the settle goes to that Mac only, under its key; the outcome shows only on that book.
        let owner = cardOwner(app), scope = owner.scope
        Task { [weak self] in
            guard let outcome = await app.confirmCardApproval(prepared) else {
                if let self, self.fence.admits(owner.book) { self.pendingApproval?.working = false }
                return
            }
            switch outcome {
            case .done(let result):
                guard let self, self.fence.admits(owner.book) else { return }
                self.pendingApproval = nil
                self.finish(pending.card.id, label: pending.card.label, outcome: .done(ApprovalCopy.confirmation(result)))
                // Settling is bookkeeping the Mac proves itself; if it doesn't arrive, the next read still shows it done.
                _ = try? await ActionRetry.run(WorkAction.cardSettle(card: pending.card.id), keys: owner.keys) { key in
                    try await app.chatFetch(scope: scope) { try await $0.confirmChatCard(ChatCardActRequest(card: pending.card.id, idempotencyKey: key)) }
                }
                guard self.fence.admits(owner.book) else { return }
                await self.refresh()
            case .failed(let failure):
                guard let self, self.fence.admits(owner.book) else { return }
                self.pendingApproval?.working = false
                self.pendingApproval?.problem = failure.message
                self.cardRefusedTick += 1
            }
        }
    }

    /// Whether an approval tapped now will show the passkey sheet: true unless this iPhone's approvals are unlocked (the
    /// Mac decides in the end, and the sheet says so before anything is sent).
    var approvalAsksPasskey: Bool {
        guard let app else { return true }
        if app.isDemoMode { return true }
        return app.approvalsUnlockedUntil(now: Date()) == nil
    }

    func cancelPendingApproval() {
        guard pendingApproval?.working != true || pendingApproval?.prepared == nil else { return }
        pendingApproval = nil
    }

    // MARK: Card outcomes, haptics and VoiceOver

    enum CardOutcome: Equatable, Sendable {
        case done(String)
        case refused(String)
    }

    /// What happened to a card tapped on this phone (the Mac's words), until the Mac's copy says where it went.
    private(set) var cardOutcomes: [Int: CardOutcome] = [:]
    private(set) var cardTapTick = 0
    private(set) var cardDoneTick = 0
    private(set) var cardRefusedTick = 0

    private func finish(_ cardId: Int, label: String?, outcome: CardOutcome) {
        cardOutcomes[cardId] = outcome
        switch outcome {
        case .done(let words):
            cardDoneTick += 1
            AccessibilityNotification.Announcement("\(label ?? "Card"): \(words)").post()
        case .refused(let words):
            cardRefusedTick += 1
            errorCount += 1
            AccessibilityNotification.Announcement("\(label ?? "Card") didn't go through. \(words)").post()
        }
    }

    private static func cardWords(_ error: Error) -> String {
        if let local = error as? ApprovalLocalRefusal { return local.message }
        if let rpc = error as? CompanionRPCError, !rpc.message.isEmpty { return rpc.message }
        return loadFailureMessage(error)
    }

    /// Every file in the composer is on the Mac (none preparing, uploading or failed).
    var attachmentsReady: Bool { attachments.allSatisfy { $0.uploaded != nil } }

    /// How many more photos and files the composer takes.
    var photosLeft: Int { max(0, ChatLimits.maxImages - attachments.filter(\.isImage).count) }
    var filesLeft: Int { max(0, ChatLimits.maxFiles - attachments.filter { !$0.isImage }.count) }

    /// Photos (from the library, the camera or the clipboard): prepared off the main thread, then uploaded.
    func addPhotos(_ photos: [(data: Data, name: String)]) {
        addPhotos(photos, prepare: ChatImagePrep.prepare)
    }

    var canvasFocusTarget: ChatThread?
    private(set) var appliedPageThread: ChatThread?

    func canvasDraftReady() {
        canvasFocusTarget = thread
        appliedPageThread = thread
    }

    func addCanvasImage(_ image: PreparedAttachment) {
        guard canAttach, photosLeft > 0 else {
            notice = "A message takes up to \(ChatLimits.maxImages) photos."
            return
        }
        let item = ComposerAttachment(id: UUID(), kind: image.kind, filename: image.filename, mime: image.mime,
                                      prepared: image, state: .waiting, uploadKey: UUID().uuidString.lowercased(), pageKeys: [])
        appendComposer(item)
        startUpload(item.id)
        canvasFocusTarget = thread
    }

    func addImages(_ images: [UIImage], name: String) {
        addPhotos(images.map { ($0, name) }, prepare: ChatImagePrep.prepare)
    }

    private func addPhotos<Source: Sendable>(_ photos: [(data: Source, name: String)],
                                              prepare: @escaping @Sendable (Source, String, Bool) throws -> PreparedAttachment) {
        let room = photosLeft
        let full = UserDefaults.standard.bool(forKey: "toolroll.fullResolution")
        for photo in photos.prefix(room) {
            let item = ComposerAttachment(id: UUID(), kind: "image", filename: ChatImagePrepName.of(photo.name), mime: "image/jpeg", prepared: nil, state: .preparing,
                                          uploadKey: UUID().uuidString.lowercased(), pageKeys: [])
            appendComposer(item)
            let data = photo.data, name = photo.name
            Task { [weak self] in
                let prepared = await Task.detached(priority: .userInitiated) { () -> Result<PreparedAttachment, ChatPrepError> in
                    do { return .success(try prepare(data, name, full)) } catch let error as ChatPrepError { return .failure(error) } catch { return .failure(.unreadable) }
                }.value
                self?.prepared(item.id, prepared)
            }
        }
        if photos.count > room { notice = "A message takes up to \(ChatLimits.maxImages) photos." }
    }

    /// Files from Files (PDFs, text, Markdown, JSON, logs): read off the main actor with a bound (a huge file is refused by
    /// its size before anything is loaded), then prepared and uploaded.
    func addFiles(_ urls: [URL]) {
        let room = filesLeft
        for url in urls.prefix(room) {
            let name = url.lastPathComponent
            let item = ComposerAttachment(id: UUID(), kind: "file", filename: name, mime: (name as NSString).pathExtension.lowercased() == "pdf" ? "application/pdf" : "text/plain",
                                          prepared: nil, state: .preparing, uploadKey: UUID().uuidString.lowercased(),
                                          pageKeys: (0..<ChatFilePrep.pdfPages).map { _ in UUID().uuidString.lowercased() })
            appendComposer(item)
            Task { [weak self] in
                let prepared = await Task.detached(priority: .userInitiated) { () -> Result<PreparedAttachment, ChatPrepError> in
                    let scoped = url.startAccessingSecurityScopedResource()
                    defer { if scoped { url.stopAccessingSecurityScopedResource() } }
                    do {
                        let data = try ChatFileReader.read(url, limit: ChatAttachmentLimits.pdfBytes)
                        return .success(try ChatFilePrep.prepare(data, filename: name))
                    } catch let error as ChatPrepError { return .failure(error) } catch { return .failure(.unreadable) }
                }.value
                self?.prepared(item.id, prepared)
            }
        }
        if urls.count > room { notice = "A message takes up to \(ChatLimits.maxFiles) files." }
    }

    /// Files dropped on the conversation (iPad), already read with the same bound as Files: prepared and uploaded the
    /// same way. Returns how many were taken (the composer's room decides; the rest are refused, said once).
    @discardableResult
    func addFileData(_ files: [(data: Data, name: String)]) -> Int {
        let room = filesLeft
        for file in files.prefix(room) {
            let name = file.name
            let item = ComposerAttachment(id: UUID(), kind: "file", filename: name, mime: (name as NSString).pathExtension.lowercased() == "pdf" ? "application/pdf" : "text/plain",
                                          prepared: nil, state: .preparing, uploadKey: UUID().uuidString.lowercased(),
                                          pageKeys: (0..<ChatFilePrep.pdfPages).map { _ in UUID().uuidString.lowercased() })
            appendComposer(item)
            let data = file.data
            Task { [weak self] in
                let prepared = await Task.detached(priority: .userInitiated) { () -> Result<PreparedAttachment, ChatPrepError> in
                    do { return .success(try ChatFilePrep.prepare(data, filename: name)) } catch let error as ChatPrepError { return .failure(error) } catch { return .failure(.unreadable) }
                }.value
                self?.prepared(item.id, prepared)
            }
        }
        if files.count > room { notice = "A message takes up to \(ChatLimits.maxFiles) files." }
        return min(room, files.count)
    }

    /// Takes a file out of the composer (and off the Mac, when it was already uploaded and not sent).
    func removeAttachment(_ id: UUID) {
        uploadTasks.removeValue(forKey: id)?.cancel()
        guard let key = composerFiles.first(where: { $0.value.contains { $0.id == id } })?.key else { return }
        composerFiles[key]?.removeAll { $0.id == id }
        // Every upload it began (the file's and its pages', finished, under way or interrupted) is cancelled on the Mac by
        // its upload id; one the Mac doesn't confirm is kept and tried again when the Mac is back.
        let scope = bookIdentity, owner = canceller(scope)
        Task { [weak self] in
            await owner?.remove(id)
            self?.cancelUnconfirmed(scope)
        }
    }

    /// The Mac named an upload for a composer file. It's recorded with the Mac it was begun on (`scope`), never the one on
    /// screen now. A file removed meanwhile, or whose book was left, has it cancelled (on that Mac, when it can be).
    private func noteBegun(_ uploadId: String, for item: UUID, scope: String?) async {
        guard let owner = canceller(scope) else { return }
        await owner.began(uploadId, for: item)
        if scope != bookIdentity || find(item) == nil {
            await owner.remove(item)
            cancelUnconfirmed(scope)
        }
    }

    /// Cancels, on the Mac, every upload of a removed file it hasn't confirmed yet, through the one worker (it also takes
    /// ids removed while it runs). A refusal that means it's gone there counts as done; anything else stays to try again
    /// when the Mac is back, and says so once.
    private func cancelUnconfirmed(_ scope: String?) {
        guard let app, app.canRunActions, let canceller = canceller(scope) else { return }
        Task { [weak self] in
            let failed = await canceller.drain { uploadId in
                do {
                    try await app.chatFetch(scope: scope) { try await $0.chatUploadCancel(uploadId: uploadId) }
                    return true
                } catch let error as CompanionRPCError where error.code == CompanionRPCError.notFound {
                    return true
                } catch {
                    return false
                }
            }
            if !failed.isEmpty, self?.bookIdentity == scope { self?.notice = "A removed file couldn't be removed from your Mac yet. It will be when your Mac is reachable." }
        }
    }

    func retryAttachment(_ id: UUID) {
        guard case .failed(_, true) = find(id)?.state else { return }
        update(id) { $0.state = .waiting }
        startUpload(id)
    }

    private func appendComposer(_ item: ComposerAttachment) {
        ensureBook()
        composerFiles[thread.key, default: []].append(item)
        if notice != nil { notice = nil }
    }

    private func find(_ id: UUID) -> ComposerAttachment? {
        composerFiles.values.lazy.flatMap { $0 }.first { $0.id == id }
    }

    private func update(_ id: UUID, _ change: (inout ComposerAttachment) -> Void) {
        for (key, list) in composerFiles {
            if let index = list.firstIndex(where: { $0.id == id }) { change(&composerFiles[key]![index]); return }
        }
    }

    private func prepared(_ id: UUID, _ result: Result<PreparedAttachment, ChatPrepError>) {
        switch result {
        case .success(let prepared):
            update(id) { $0.prepared = prepared; $0.state = .waiting }
            startUpload(id)
        case .failure(let error):
            update(id) { $0.state = .failed(error.message, retry: false) }
            errorCount += 1
        }
    }

    /// Starts (or resumes) an upload when the Mac can be reached; otherwise it waits for the connection.
    private func startUpload(_ id: UUID) {
        guard uploadTasks[id] == nil, let item = find(id), item.prepared != nil, item.uploaded == nil else { return }
        guard app?.canRunActions == true else { update(id) { $0.state = .waiting }; return }
        uploadTasks[id] = Task { [weak self] in
            await self?.upload(id)
            self?.uploadTasks[id] = nil
        }
    }

    /// Uploads waiting for the Mac start now (the connection came back), and removed files' cancellations go out.
    private func resumeUploads() {
        cancelUnconfirmed(bookIdentity)
        for item in composerFiles.values.flatMap({ $0 }) where item.state == .waiting { startUpload(item.id) }
    }

    private func upload(_ id: UUID) async {
        guard let app, let item = find(id), let prepared = item.prepared else { return }
        await uploadGate.acquire()
        defer { Task { await uploadGate.release() } }
        guard !Task.isCancelled, find(id) != nil else { return }
        update(id) { $0.state = .uploading(0) }
        // Every part of this file goes to the Mac whose book it was added to, or nowhere.
        let scope = bookIdentity, ticket = fence.ticket()
        let uploader = ChatUploader(
            begin: { promise in try await app.chatFetch(scope: scope) { try await $0.chatUploadBegin(promise) } },
            part: { uploadId, offset, data in try await app.chatFetch(scope: scope) { try await $0.chatUploadPart(uploadId: uploadId, offset: offset, data: data) } },
            finish: { uploadId in try await app.chatFetch(scope: scope) { try await $0.chatUploadFinish(uploadId: uploadId) } })
        let total = Double(prepared.data.count + prepared.pages.reduce(0) { $0 + $1.count })
        var done = 0.0
        let report: @Sendable (Double, Double, Double) -> Void = { [weak self] base, size, fraction in
            Task { @MainActor in self?.progress(id, (base + size * fraction) / max(1, total)) }
        }
        do {
            let size = Double(prepared.data.count)
            let begun: @Sendable (String) -> Void = { [weak self] uploadId in Task { @MainActor in await self?.noteBegun(uploadId, for: id, scope: scope) } }
            let main = try await uploader.upload(prepared.data, promise: ChatUploadPromise(idempotencyKey: item.uploadKey, kind: prepared.kind, mime: prepared.mime,
                filename: prepared.filename, sha256: prepared.sha256, bytes: prepared.data.count), begun: begun, progress: { report(0, size, $0) })
            done += size
            var pages: [String] = []
            for (index, page) in prepared.pages.enumerated() where index < item.pageKeys.count {
                let base = done, pageSize = Double(page.count)
                let uploadedPage = try await uploader.upload(page, promise: ChatUploadPromise(idempotencyKey: item.pageKeys[index], kind: "page", mime: "image/jpeg",
                    filename: "\((prepared.filename as NSString).deletingPathExtension)-page-\(index + 1).jpg", sha256: ChatAttachmentHash.sha256(page), bytes: page.count,
                    source: prepared.sha256, page: index + 1), begun: begun, progress: { report(base, pageSize, $0) })
                done += pageSize
                pages.append(uploadedPage.id)
            }
            // Another book on screen now: nothing of this upload touches it (the file's uploads are cancelled on its Mac).
            guard fence.admits(ticket) else { return }
            await Task.yield()
            let uploadIds = await canceller(scope)?.uploads(of: id) ?? []
            guard fence.admits(ticket) else { return }
            update(id) { $0.state = .uploaded(ChatOutboxAttachment(id: main.id, kind: main.kind, mime: main.mime, bytes: main.bytes, sha256: main.sha256,
                                                                   filename: main.filename, pages: pages, uploadIds: uploadIds)) }
            attachmentLoader.remember(main.id, data: prepared.data)
            #if DEBUG
            applyDebugActions()
            #endif
        } catch ChatUploadError.refused(_, let message) {
            guard fence.admits(ticket) else { return }
            update(id) { $0.state = .failed(message, retry: false) }
            errorCount += 1
        } catch is CancellationError {
            return
        } catch {
            guard fence.admits(ticket) else { return }
            update(id) { $0.state = .failed(app.canRunActions ? "It didn't finish uploading." : "Your Mac can't be reached.", retry: true) }
        }
    }

    private func progress(_ id: UUID, _ fraction: Double) {
        guard case .uploading = find(id)?.state else { return }
        update(id) { $0.state = .uploading(min(1, fraction)) }
    }

    /// Whether a tap on Send goes out now (the Mac is connected, the thread has an authoritative read, and it accepts messages).
    var canSendNow: Bool { actionAvailability.canSend }

    /// The line under the composer when Send is off, or nil.
    var composerCaption: String? {
        guard let app else { return nil }
        if !app.canRunActions {
            return draft.isEmpty ? "Offline" : "Offline. Draft not sent."
        }
        if stale { return nil }
        if let chat, !chat.canSend { return chat.problem ?? "Chat is unavailable." }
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
        direct.openLead()
        tab = .lead
        let resolvedTitle = title ?? (target == .lead ? "Lead" : book.recents.first { $0.thread == target }?.title ?? target.taskId ?? "Task")
        if target != thread { flushPendingDraft() }
        if target != .lead, !target.isPast { book.noteOpened(target, title: resolvedTitle, at: now()); scheduleSave() }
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

    func appear(_ screen: UUID) {
        ensureBook()
        lifetime.appeared(screen)
        guard visible else { return }
        if chat == nil { showCached() }
        restart()
    }

    func disappear(_ screen: UUID) {
        lifetime.disappeared(screen)
        if !visible {
            stopWatch()
            flushPendingDraft()
        }
    }

    /// Foreground: read again and watch (when on screen); resume ambiguous sends.
    func foreground() {
        lifetime.setForeground(true)
        ensureBook()
        if visible { restart() }
        scheduleRetries()
    }

    /// Background: the socket closes; stop watching (what's shown stays).
    func background() {
        lifetime.setForeground(false)
        for box in directBoxes.values { box.secrets.leave() }
        stopWatch()
        retryTask?.cancel()
        retryTask = nil
        flushBeforeLeaving()
    }

    private func flushPendingDraft() {
        guard let scope = bookIdentity, saveTask != nil || failedSaves[scope] != nil else { return }
        flushSave()
    }

    func flushBeforeLeaving() {
        flushPendingDraft()
        if threadSnapshotSaveTask != nil { flushThreadSnapshotSave() }
        for (scope, failed) in failedSaves where scope != bookIdentity {
            if (try? store.save(failed.book, revision: failed.revision)) != nil { failedSaves[scope] = nil }
        }
    }

    /// The connection changed (reconnected, went offline).
    func connectionChanged() {
        guard let app else { return }
        if app.canRunActions {
            if visible { restart() }
            scheduleRetries()
            resumeUploads()
        } else {
            if chat != nil { stale = true }
            if directAccess.directList != nil {
                directAccess.directListStale = true
                directListStale = true
            }
        }
    }

    /// Another Mac came on screen: the book switches to that Mac's (nothing of the previous one stays on screen, and its
    /// uploads and sends stop: each was addressed to its own Mac).
    func macChanged() {
        flushBeforeLeaving()
        if bookIdentity == nil { resetThreads() }
        earlierConversations = []
        justMoved = nil
        teamLeads = nil
        domainLead = nil
        recentLeadIDs = []
        changingPin = false
        pinnedLeads = []
        leadLoadProblem = nil
        if thread.isPast { open(.lead) }
        ensureBook()
        if visible { restart() }
        scheduleRetries()
    }

    /// A Mac was removed from this iPhone: when the book on screen is its book, it's discarded now (so nothing can flush it
    /// back after its file was deleted); its upload ledger goes either way.
    func retire(scope: String) {
        failedSaves[scope] = nil
        if bookIdentity == scope { forget() }
        cancellers[scope] = nil
    }

    /// The pairing went (removed, refused, damaged): drafts, sends and cached conversations are wiped.
    func forget() {
        stopWatch()
        for task in uploadTasks.values { task.cancel() }
        uploadTasks = [:]
        composerFiles = [:]
        // This Mac is gone: its upload ledger goes with it (its Mac drops unsent uploads of a removed iPhone).
        if let scope = bookIdentity { cancellers[scope] = nil }
        fence.retire()
        attachmentLoader.forget()
        retryTask?.cancel()
        retryTask = nil
        saveTask?.cancel()
        saveTask = nil
        threadSnapshotSaveTask?.cancel()
        threadSnapshotSaveTask = nil
        threadSnapshot = nil
        threadSnapshotRevision = 0
        prewarmTask?.cancel()
        prewarmTask = nil
        ChatMarkdownCache.shared.clear()
        // The forgotten Mac's own book file is deleted by AppState (dropData); other Macs' books stay.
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
        pastReturn = .lead
        earlierConversations = []
        justMoved = nil
        teamLeads = nil
        domainLead = nil
        recentLeadIDs = []
        changingPin = false
        pinnedLeads = []
        leadLoadProblem = nil
        stream = ChatStreamState(threadKey: "lead")
        resetThreads()
        tab = .work
        inFlight = []
        cardOutcomes = [:]
        pendingApproval = nil
        direct.openLead()
    }

    // MARK: Reading and watching

    func leadSettingChanged() {
        guard visible else { return }
        readGate.invalidate()
        restart()
    }

    private func restart() {
        stopWatch()
        let gen = readGate.ticket()
        watchTask = Task { [weak self] in
            guard let self else { return }
            await self.refresh(gen: gen)
            await self.watchLoop(gen: gen)
        }
    }

    @ObservationIgnored private var watchedGeneration: Int?

    private func updateWatchdog() {
        guard let gen = watchedGeneration, chat?.busy == true || live != nil else {
            watchdog?.cancel()
            watchdog = nil
            freshness = ChatWatchFreshness()
            return
        }
        guard watchdog == nil else { return }
        watchdog = Task { [weak self] in
            while !Task.isCancelled {
                do { try await Task.sleep(for: .seconds(1)) } catch { return }
                guard let self, !Task.isCancelled, self.watchedGeneration == gen else { return }
                self.checkFreshness(gen: gen)
            }
        }
    }

    private func checkFreshness(gen: Int) {
        guard visible, readGate.admits(gen), app?.canRunActions == true else { return }
        if freshness.needsRecovery(busy: chat?.busy == true, live: live, now: .now) { restart() }
    }

    private func stopWatch() {
        watchedGeneration = nil
        watchdog?.cancel()
        watchdog = nil
        watchTask?.cancel()
        watchTask = nil
    }

    /// Reads the shown thread again.
    func refresh() async {
        await refresh(gen: readGate.ticket())
    }

    /// Pull-to-refresh or explicit retry: connects first when offline, then refreshes the conversation.
    func manualRefresh() async {
        guard let app else { return }
        if !app.isDemoMode && app.connection != .connected {
            _ = await app.reconnect(quiet: false)
        }
        await refresh()
    }

    private func refresh(gen: Int) async {
        guard let app else { return }
        ensureBook()
        if !app.isDemoMode, app.connection != .connected {
            if chat != nil {
                stale = true
                phase = .loaded
            } else if app.connection == .connecting {
                phase = .loading
            }
            if !app.isOffline { app.startBackgroundReconnect() }
            return
        }
        if !app.isDemoMode, let features = app.macFeatures, !features.contains(ChatLimits.feature) {
            phase = .unsupported
            return
        }
        if chat == nil, phase != .loaded { phase = .loading }
        let target = thread
        let holdScope = app.currentScrollScope
        guard let number = readGate.beginRead(ticket: gen) else { return }
        let observed = stream.live
        do {
            let read = try await app.chatFetch(scope: bookIdentity) { try await $0.chatRead(thread: target) }
            // The running answer's words are on screen: its saved copy is ready to draw before it takes their place.
            if live != nil, let answer = read.messages.last(where: { $0.role == .assistant }) {
                for one in Self.proseOf(answer, scope: target.key) {
                    _ = await ChatMarkdownCache.shared.parseAndCache(messageId: one.messageId, text: one.text)
                }
            }
            guard !Task.isCancelled, readGate.acceptRead(number, ticket: gen) else { return }
            let immediate = CompanionUrgentChange.chatRequiresImmediateApply(current: chat, next: read)
            let finishApply: @MainActor () -> Void = { [weak self] in
                guard let self else { return }
                let outcome = self.readGate.commitRead(number, ticket: gen)
                guard outcome.commit else { return }
                self.apply(read, clear: self.stream.live == observed, markStale: outcome.markStale)
            }
            if immediate {
                app.scrollGate.applyImmediately(clearingKey: "chat:\(target.key)", finishApply)
            } else {
                app.scrollGate.applyOrDefer(key: "chat:\(target.key)", scope: holdScope, finishApply)
            }
        } catch {
            guard !Task.isCancelled else { return }
            let rpc = error as? CompanionRPCError
            let isRefusal = rpc.flatMap { ChatAccessRefusal.of(code: $0.code) } != nil
            let isUnsupported = rpc?.code == "route_not_allowed"
            switch readGate.handleFailure(
                number,
                ticket: gen,
                isRefusal: isRefusal,
                isUnsupported: isUnsupported,
                hasShown: chat != nil
            ) {
            case .ignore:
                break
            case .dropAndFail:
                app.scrollGate.dropDeferred(key: "chat:\(target.key)")
                readFailed(error)
            case .keepBufferedAndMarkStale:
                if chat != nil {
                    stale = true
                    phase = .loaded
                }
            }
        }
    }

    private func apply(_ read: PhoneChat, clear: Bool = true, markStale: Bool = false) {
        let chatChanged = chat != read
        let hadSavedAt = savedAt != nil
        if chatChanged { chat = read }
        if phase != .loaded { phase = .loaded }
        if stale != markStale { stale = markStale }
        let now = self.now()
        if chatChanged || !hadSavedAt { savedAt = now }
        if read.key != stream.threadKey { stream.adoptKey(read.key) }
        if thread != .lead, let title = read.thread.title, !title.isEmpty {
            if threadTitle != title { threadTitle = title }
            if !thread.isPast && chatChanged { book.noteOpened(thread, title: title, at: now) }
        }
        // The Mac's list wins, keeping one just moved to Earlier that it doesn't list yet at the top.
        let listed = Set(read.conversations.map(\.id))
        let moved = earlierConversations.filter { $0.id == justMoved && !listed.contains($0.id) }
        if moved.isEmpty && justMoved != nil { justMoved = nil }
        let nextEarlier = moved + read.conversations
        if earlierConversations != nextEarlier { earlierConversations = nextEarlier }
        // Sends the conversation now shows are done; the Mac's copy carries their state from here.
        let settled = ChatTimeline.settled(chat: read, outbox: book.outbox)
        if !settled.isEmpty { book.outbox.removeAll { settled.contains($0.key) } }
        // A finished answer stays on screen until a read that holds it; then it goes even if the next one already runs.
        let finished = stream.live?.done == true
        if (clear && finished) || (!read.busy && (clear || finished)) {
            stream.clearLive()
            if live != nil { live = nil }
        }
        if chatChanged || !settled.isEmpty || !hadSavedAt {
            book.cache(read, for: thread.key, at: now)
            scheduleSave()
        }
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
    private func refuse(_ refusal: ChatAccessRefusal, threadKeys submitted: Set<String>? = nil, purgeDirect: Bool = true) {
        let refused = book.forget(refusal, threadKeys: submitted ?? threadKeys)
        if refusal == .notApprover {
            if purgeDirect {
                _ = directAccess.purge(.notApprover, pairingTicket: fence.ticket(), fence: fence, persisted: &threadSnapshot)
                if threadSnapshot != nil { claimThreadSnapshotRevision() }
                syncDirectAccessState()
                directFailure = nil
                ChatMarkdownCache.shared.clear()
            }
        } else {
            mutateThreadSnapshot { $0.forget(refusal, threadKeys: refused) }
            for key in refused { ChatMarkdownCache.shared.removeAll(messageIdPrefix: "\(key):") }
        }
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
        flushThreadSnapshotSave()
        // Retries carry on for other threads' sends; the refused thread's are Not sent now, so nothing retries there.
        scheduleRetries()
    }

    private func showCached() {
        if let cached = book.chats[thread.key] {
            chat = cached.chat
            savedAt = cached.savedAt
            stale = true
            phase = .loaded
        } else if let hydrated = threadSnapshot?.hydratedLeadChat(for: thread.key) {
            chat = hydrated.chat
            savedAt = hydrated.savedAt
            stale = true
            phase = .loaded
        } else {
            chat = nil
            stale = false
            phase = .idle
        }
    }

    private func watchLoop(gen: Int) async {
        guard !thread.isPast, !Task.isCancelled, readGate.admits(gen), visible else { return }
        watchedGeneration = gen
        updateWatchdog()
        defer {
            if watchedGeneration == gen, !Task.isCancelled {
                watchedGeneration = nil
                updateWatchdog()
            }
        }
        // Quick at first, then slower while the Mac keeps refusing; any record starts it over.
        var retry = ChatWatchRetry()
        while !Task.isCancelled, readGate.admits(gen), visible {
            guard let app else { return }
            if phase == .unsupported || phase == .notApprover { return }
            guard app.canRunActions, phase == .loaded else {
                var wait = 1
                if app.canRunActions, case .failed = phase { wait = retry.next() }
                do { try await Task.sleep(for: .seconds(wait)) } catch { return }
                // A failed first read has no cached chat. The socket can still be
                // connected, so there may never be a connectionChanged callback.
                if app.canRunActions, readGate.admits(gen) { await refresh(gen: gen) }
                continue
            }
            let target = thread
            do {
                let records = try await app.chatFetch(scope: bookIdentity) { try await $0.watchChat(thread: target) }
                guard !Task.isCancelled, readGate.admits(gen) else { return }
                stream.newStream()
                for try await record in records {
                    guard !Task.isCancelled, readGate.admits(gen) else { return }
                    retry.reset()
                    handle(record, gen: gen)
                }
            } catch let error as CompanionRPCError where ChatAccessRefusal.of(code: error.code) != nil {
                // The Mac ended or refused the watch because this account lost sight of the thread.
                if readGate.admits(gen) { refuse(ChatAccessRefusal.of(code: error.code)!) }
                return
            } catch let error as CompanionRPCError where error.code == ChatErrorCode.standingRevoked {
                stopWatch()
                stale = true
                return
            } catch {
                if Task.isCancelled || !readGate.admits(gen) { return }
            }
            // The stream ended (the Mac restarted it, the socket dropped): read again, then watch again.
            try? await Task.sleep(for: .seconds(retry.next()))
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
            // Finished after a read already brought the saved answer: there is nothing left to keep on screen.
            if let snapshot = stream.live, !(snapshot.done && live == nil) { live = snapshot }
            Task { [weak self] in
                guard let self, self.visible, self.readGate.admits(gen) else { return }
                await self.refresh(gen: gen)
                if self.readGate.admits(gen) { self.replyTick += 1 }
            }
        }
    }

    // MARK: Sending

    /// The tap on Send: one new key, the bubble at once, then delivery.
    func reorder(_ target: ChatThread, expected: [Int], order: [Int]) async {
        guard let app, target == thread else { return }
        let scope = bookIdentity
        do {
            let moved = try await app.chatFetch(scope: scope) {
                try await $0.chatReorder(thread: target, expected: expected, order: order)
            }
            guard bookIdentity == scope, target == thread else { return }
            if !moved { notice = "The queue changed. Check the order and try again." }
            await refresh()
        } catch {
            if bookIdentity == scope && target == thread { notice = "Couldn’t move these messages. Try again." }
        }
    }

    /// Takes back a message the lead hasn't read yet.
    func removeWaiting(_ message: Int) async {
        guard let app else { return }
        let scope = bookIdentity, target = thread
        do {
            let removed = try await app.chatFetch(scope: scope) { try await $0.chatQueuedRemove(thread: target, message: message) }
            guard bookIdentity == scope, target == thread else { return }
            if !removed { notice = "Already sent. The lead read it before it could be removed." }
            await refresh()
        } catch {
            if bookIdentity == scope && target == thread { notice = "Couldn’t remove this message. Check your Mac and try again." }
        }
    }

    func stopTurn() async {
        guard canStopTurn, let app, let live else { return }
        let scope = bookIdentity, target = thread, turn = live.turn
        do {
            let stopped = try await app.chatFetch(scope: scope) { try await $0.chatStop(thread: target, turn: turn) }
            guard bookIdentity == scope, target == thread else { return }
            if !stopped { notice = "This turn is no longer available to stop." }
            await refresh()
        } catch {
            if bookIdentity == scope && target == thread { notice = "Couldn’t stop this turn. Check your Mac and try again." }
        }
    }

    func send() { send(setup: nil) }

    /// `crew`: the job whose agents get the message too. Words only. False when nothing was sent.
    @discardableResult
    func send(setup: SendSetup?, crew: LeadMessageCrew? = nil) -> Bool {
        let text = draft.trimmingCharacters(in: .whitespacesAndNewlines)
        let files = attachments
        guard !text.isEmpty || !files.isEmpty, text.count <= ChatLimits.maxCharacters, canSendNow, attachmentsReady else { return false }
        ensureBook()
        let entry = ChatOutboxEntry(key: UUID().uuidString.lowercased(), threadKey: chat?.key ?? thread.key, text: text, createdAt: now(),
                                    attachments: files.compactMap(\.uploaded), setup: setup, crew: files.isEmpty && setup == nil ? crew : nil)
        if !isWorking { asked = (entry.key, entry.createdAt) }
        book.send(entry, from: thread.key)
        book.setDraft("", for: thread.key)
        appliedPageThread = nil
        let sentIds = files.map(\.id)
        let owner = canceller(bookIdentity)
        Task { for one in sentIds { await owner?.sent(one) } }
        composerFiles[thread.key] = []
        notice = nil
        sentCount += 1
        messageTick += 1
        if let attempt = beginDelivery(entry.key) { Task { await deliver(attempt) } }
        return true
    }

    /// A tapped choice goes as the person's own message. What they were typing stays in the composer.
    func answer(_ ask: ChatAsk, with option: String) {
        guard ask.open, ask.options.contains(option), !answered(ask), canSendNow else { return }
        ensureBook()
        let entry = ChatOutboxEntry(key: UUID().uuidString.lowercased(), threadKey: chat?.key ?? thread.key, text: option, createdAt: now(), attachments: [])
        answeredAsks[entry.key] = ask.turn
        if !isWorking { asked = (entry.key, entry.createdAt) }
        book.send(entry)
        notice = nil
        sentCount += 1
        messageTick += 1
        if let attempt = beginDelivery(entry.key) { Task { await deliver(attempt) } }
    }

    /// Retry after a refusal: a new tap, so a new key (the refused one is never reused).
    func retry(_ key: String) {
        guard canRetry, let old = book.outbox.first(where: { $0.key == key }), !old.isDropped else { return }
        let entry = old.again(key: UUID().uuidString.lowercased(), at: now())
        book.outbox.removeAll { $0.key == key }
        answeredAsks[entry.key] = answeredAsks.removeValue(forKey: key)
        if !isWorking { asked = (entry.key, entry.createdAt) }
        book.send(entry)
        sentCount += 1
        messageTick += 1
        if let attempt = beginDelivery(entry.key) { Task { await deliver(attempt) } }
    }

    /// Puts a refused message back in the composer to change it.
    func edit(_ key: String) {
        guard let old = book.outbox.first(where: { $0.key == key }), !old.isDropped else { return }
        answeredAsks[key] = nil
        draft = old.text
        book.takeBack(old, to: thread.key)
        // Its files go back in the composer as they are on the Mac (uploaded, not sent).
        for file in old.attachments {
            let preview = attachmentLoader.cached(file.id, variant: .full).map { PreparedAttachment(kind: file.kind, mime: file.mime, filename: file.filename, data: $0) }
            let restored = ComposerAttachment(id: UUID(), kind: file.kind, filename: file.filename, mime: file.mime, prepared: preview, state: .uploaded(file),
                                              uploadKey: "", pageKeys: [])
            appendComposer(restored)
            let ids = file.uploadIds, item = restored.id
            let owner = canceller(bookIdentity)
            Task { for uploadId in ids { await owner?.began(uploadId, for: item) } }
        }
        flushSave()
    }

    func remove(_ key: String) {
        answeredAsks[key] = nil
        book.outbox.removeAll { $0.key == key }
        flushSave()
    }

    private struct DeliveryAttempt {
        let entry: ChatOutboxEntry
        let target: ChatThread
        let ticket: CompanionSessionFence.Ticket
        let receipt: Task<Bool, Never>
    }

    private func beginDelivery(_ key: String) -> DeliveryAttempt? {
        guard let ticket = fence.ticket(), !inFlight.contains(key),
              let index = book.outbox.firstIndex(where: { $0.key == key && $0.state == .sending }) else { return nil }
        let entry = book.outbox[index]
        inFlight.insert(key)
        book.outbox[index].attempts += 1
        return DeliveryAttempt(entry: entry, target: ChatThread(key: entry.threadKey) ?? thread,
                               ticket: ticket, receipt: enqueueSave())
    }

    private func deliver(_ attempt: DeliveryAttempt, saved: ((ChatOutboxEntry.State) -> Void)? = nil) async {
        let entry = attempt.entry, ticket = attempt.ticket, target = attempt.target
        let key = entry.key
        defer {
            if fence.admits(ticket) { inFlight.remove(key) }
        }
        let durable = await attempt.receipt.value
        guard let app else { return }
        guard fence.admits(ticket), bookIdentity == app.chatScope,
              book.outbox.contains(where: { $0.key == key && $0.state == .sending }) else { return }
        guard durable else {
            if entry.attempts == 0 {
                update(key) { $0.state = .notSent(reason: "Couldn’t save this message. Try again.") }
            } else {
                update(key) { $0.state = .unconfirmed }
            }
            errorCount += 1
            enqueueSave()
            return
        }
        guard app.appIsActive, app.canRunActions, !Task.isCancelled else {
            inFlight.remove(key)
            scheduleRetries()
            return
        }
        guard entry.withinRetryHorizon(now: now()) else {
            update(key) { $0.state = .unconfirmed }
            enqueueSave()
            return
        }
        // This send belongs to this book's Mac: it goes out only while that Mac is on screen, and its answer lands only in
        // this book. An answer that comes after a switch is dropped; the send stays in its own book (saved on the
        // switch) and its retry, with the same key, gets the same message back when that Mac is on screen again.
        let scope = bookIdentity
        do {
            let ids = entry.attachmentIds
            let result = try await app.chatFetch(scope: scope) {
                if let crew = entry.crew { return try await $0.chatSend(thread: target, text: entry.text, idempotencyKey: entry.key, crew: crew.board) }
                return try await $0.chatSend(thread: target, text: entry.text, attachments: ids, idempotencyKey: entry.key, setup: entry.setup)
            }
            guard fence.admits(ticket) else { return }
            let state = ChatOutboxEntry.State.saved(message: result.message, delivery: result.delivery)
            update(key) { $0.state = state }
            saved?(state)
            if visible { await refresh() }
            guard fence.admits(ticket) else { return }
        } catch {
            guard fence.admits(ticket) else { return }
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
                inFlight.remove(key)
                scheduleRetries()
            case .conflict:
                update(key) { $0.state = .unconfirmed }
                errorCount += 1
            case .refused(let reason):
                update(key) { $0.state = .notSent(reason: reason) }
                errorCount += 1
            }
        }
        enqueueSave()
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
        guard retryTask == nil, app?.appIsActive == true,
              book.nextRetry(excluding: inFlight) != nil else { return }
        if book.expireRetries(now: now()) { scheduleSave() }
        guard app?.canRunActions == true, let next = book.nextRetry(excluding: inFlight) else { return }
        let ticket = fence.ticket()
        let delay = ChatOutboxEntry.retryDelay(attempt: max(next.attempts, 1))
        let key = next.key
        retryTask = Task { [weak self, sleep] in
            do { try await sleep(.seconds(delay)) } catch { return }
            guard !Task.isCancelled, let self, self.fence.admits(ticket) else { return }
            defer {
                if !Task.isCancelled, self.fence.admits(ticket) {
                    self.retryTask = nil
                    self.scheduleRetries()
                }
            }
            guard self.app?.appIsActive == true, self.app?.canRunActions == true else { return }
            // A suspension can outlast the Mac's idempotency window.
            if self.book.expireRetries(now: self.now()) { self.scheduleSave() }
            if let attempt = self.beginDelivery(key) { await self.deliver(attempt) }
        }
    }

    // MARK: Keeping the book

    /// The book for the current pairing (or an in-memory one in the demo), loaded once per pairing.
    private func ensureBook(restored: CompanionLaunchSnapshot? = nil) {
        guard let app, app.launchRestore == nil else { return }
        let identity = app.isTerminal ? nil : app.chatScope
        guard identity != bookIdentity else { return }
        let switching = bookIdentity != nil
        if switching {
            flushBeforeLeaving()
            retryTask?.cancel()
            retryTask = nil
            inFlight.removeAll()
        }
        let left = bookIdentity
        bookIdentity = identity
        appliedPageThread = nil
        canvasFocusTarget = nil
        // A new generation: every send, upload and drop ticket of the previous book is stale from here on.
        if let identity { fence.enter(identity) } else { fence.retire() }
        if switching {
            resetThreads()
            // Another pairing (or the demo) took over: nothing of the old one stays on screen (its cards' outcomes and a
            // card approval waiting on its sheet included).
            readGate.invalidate()
            cardOutcomes = [:]
            pendingApproval = nil
            for task in uploadTasks.values { task.cancel() }
            uploadTasks = [:]
            // The left book's composer files are dropped: their uploads are cancelled on their own Mac when it's back.
            let dropped = composerFiles.values.flatMap { $0 }.map(\.id)
            if let owner = canceller(left) { Task { for item in dropped { await owner.remove(item) } } }
            composerFiles = [:]
            attachmentLoader.forget()
            threadSnapshotSaveTask?.cancel()
            threadSnapshotSaveTask = nil
            threadSnapshot = nil
            threadSnapshotRevision = 0
            prewarmTask?.cancel()
            prewarmTask = nil
            ChatMarkdownCache.shared.clear()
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
            threadSnapshot = nil
            threadSnapshotRevision = 0
            directAccess.reset()
            directAccess.setDemoEmpty()
            syncDirectAccessState()
        } else if let identity, let record = app.pairedRecord {
            let interval = Self.signposter.beginInterval("SnapshotRestore")
            if let failed = failedSaves[identity] {
                book = failed.book
                flushSave()
            } else {
                book = restored?.book ?? store.load(machineId: record.machineId, deviceId: record.deviceId)
            }
            if book.expireRetries(now: now()) { scheduleSave() }
            let list = restored == nil ? threadSnapshotStore.load(machineId: record.machineId, deviceId: record.deviceId) : restored?.threads
            if let loaded = list {
                threadSnapshot = loaded
                threadSnapshotRevision = 0
                directAccess.hydrate(from: loaded)
                syncDirectAccessState()
            } else {
                threadSnapshot = CompanionThreadSnapshot(machineId: record.machineId, deviceId: record.deviceId)
                threadSnapshotRevision = 0
                directAccess.reset()
                syncDirectAccessState()
            }
            showCached()
            Self.signposter.endInterval("SnapshotRestore", interval)
        } else {
            book = CompanionChatBook(machineId: "", deviceId: "")
            threadSnapshot = nil
            threadSnapshotRevision = 0
            directAccess.reset()
            syncDirectAccessState()
        }
    }

    /// The Mac found a key this phone doesn't know by its shape.
    func holdDirectDraft(_ thread: String) {
        if book.drafts["direct:" + thread] != nil { saveDraft { $0.hold("direct:" + thread) } }
    }

    /// What was saved of a box goes at once when it holds something like a key.
    private func saveDraft(_ change: (inout CompanionChatBook) -> Void) {
        guard app?.launchRestore == nil else { return }
        let held = book.held
        change(&book)
        if book.held == held { scheduleSave() } else { enqueueSave() }
    }

    private func scheduleSave() {
        saveTask?.cancel()
        guard bookIdentity != nil, bookIdentity != "demo", !book.machineId.isEmpty, !book.deviceId.isEmpty else { return }
        let ticket = fence.ticket()
        saveTask = Task { [weak self, sleep] in
            do { try await sleep(.milliseconds(600)) } catch { return }
            guard !Task.isCancelled, let self, self.fence.admits(ticket) else { return }
            self.enqueueSave()
        }
    }

    @discardableResult
    private func enqueueSave() -> Task<Bool, Never> {
        saveTask?.cancel()
        guard let scope = bookIdentity else { return Task { false } }
        if scope == "demo" { return Task { true } }
        let ticket = fence.ticket()
        let receipt = store.enqueue(book)
        saveTask = Task { [weak self] in
            guard await receipt.value, !Task.isCancelled, let self, self.fence.admits(ticket) else { return }
            self.failedSaves[scope] = nil
            self.saveTask = nil
        }
        return receipt
    }

    private func flushSave() {
        saveTask?.cancel()
        saveTask = nil
        guard let scope = bookIdentity, scope != "demo", !book.machineId.isEmpty, !book.deviceId.isEmpty else { return }
        let revision = store.nextRevision(machineId: book.machineId, deviceId: book.deviceId)
        do {
            try store.save(book, revision: revision)
            failedSaves[scope] = nil
        } catch {
            failedSaves[scope] = (book.withoutKeys, revision)
        }
    }

    @discardableResult
    private func mutateThreadSnapshot<T>(_ body: (inout CompanionThreadSnapshot) -> T) -> T? {
        guard var snapshot = threadSnapshot, !snapshot.machineId.isEmpty, !snapshot.deviceId.isEmpty else { return nil }
        let result = body(&snapshot)
        threadSnapshot = snapshot
        threadSnapshotRevision = threadSnapshotStore.nextRevision(machineId: snapshot.machineId, deviceId: snapshot.deviceId)
        return result
    }

    private func scheduleThreadSnapshotSave() {
        threadSnapshotSaveTask?.cancel()
        let revision = threadSnapshotRevision
        guard revision > 0 else { return }
        let ticket = fence.ticket()
        threadSnapshotSaveTask = Task { [weak self, sleep] in
            do { try await sleep(.milliseconds(600)) } catch { return }
            guard !Task.isCancelled, let self, self.fence.admits(ticket),
                  self.bookIdentity != nil, self.bookIdentity != "demo",
                  self.threadSnapshotRevision == revision,
                  let snapshot = self.threadSnapshot, !snapshot.machineId.isEmpty else { return }
            let store = self.threadSnapshotStore
            let saved = await Task.detached(priority: .utility) {
                (try? store.save(snapshot, revision: revision)) == true
            }.value
            guard saved, !Task.isCancelled, self.fence.admits(ticket), self.threadSnapshotRevision == revision else { return }
            self.threadSnapshotSaveTask = nil
        }
    }

    private func flushThreadSnapshotSave() {
        threadSnapshotSaveTask?.cancel()
        threadSnapshotSaveTask = nil
        let revision = threadSnapshotRevision
        guard revision > 0, bookIdentity != nil, bookIdentity != "demo",
              let snapshot = threadSnapshot, !snapshot.machineId.isEmpty else { return }
        _ = try? threadSnapshotStore.save(snapshot, revision: revision)
    }
}

/// At most `limit` uploads at a time; the rest wait their turn in order.
actor ChatUploadGate {
    private let limit: Int
    private var running = 0
    private var waiting: [CheckedContinuation<Void, Never>] = []

    init(limit: Int) { self.limit = limit }

    func acquire() async {
        if running < limit { running += 1; return }
        await withCheckedContinuation { waiting.append($0) }
    }

    func release() {
        if waiting.isEmpty { running = max(0, running - 1) } else { waiting.removeFirst().resume() }
    }
}

enum ChatImagePrepName {
    /// The name a photo is sent under (always a JPEG).
    static func of(_ name: String) -> String {
        let base = (name as NSString).deletingPathExtension
        return (base.isEmpty ? "photo" : base) + ".jpg"
    }
}

extension LeadChatModel {
    func openContinuation(_ text: String, on target: PairedMac, from scope: String) -> String? {
        guard let app, app.chatScope == scope, bookIdentity == scope,
              app.macs.contains(where: {
                  $0.id == target.id && $0.scope == target.scope && $0.record.workspaceId == target.record.workspaceId &&
                  $0.record.recoveryGeneration == target.record.recoveryGeneration &&
                  $0.record.macStaticPubBase64Url == target.record.macStaticPubBase64Url
              }), app.macSummaries.contains(where: { $0.id == target.id && $0.reach != .refused }),
              target.scope != scope, !app.isDemoMode else { return "The pairing changed. Choose the destination again." }
        guard composerFiles.values.allSatisfy(\.isEmpty) else { return "Send or remove pending attachments before switching." }
        guard let saved = failedSaves[target.scope]?.book ?? store.readableBook(machineId: target.record.machineId, deviceId: target.record.deviceId)
        else { return "Couldn’t check the destination draft. Nothing was changed." }
        guard saved.drafts[ChatThread.lead.key] == nil else { return "There’s already a Lead draft there. Send or clear it first." }
        flushBeforeLeaving()
        guard failedSaves[scope] == nil else { return "Couldn’t save your draft. Stay here and try again." }
        app.switchMac(to: target.id)
        guard app.activeMacID == target.id, app.chatScope == target.scope, bookIdentity == target.scope,
              !app.isTerminal else { return "Couldn’t switch destinations. Nothing was sent." }
        open(.lead)
        guard book.prepareContinuation(text, destination: target.scope) else { return "Couldn’t add the excerpt. Nothing was sent." }
        flushSave()
        if failedSaves[target.scope] != nil { notice = "Draft couldn’t be saved. Keep this chat open." }
        return nil
    }
}
