import os
import SwiftUI
import ToolrollCompanionCore
import ToolrollSharedUI

struct DirectChatView: View {
    private static let signposter = OSSignposter(subsystem: "dev.toolroll.ios", category: "DirectChat")

    let app: CompanionAppState
    let chat: LeadChatModel
    let id: String
    let scope: String?
    @Environment(\.scenePhase) private var phase
    @State private var snapshot: DirectSnapshot?
    @State private var authority = DirectChat.Authority()
    @State private var cachedSavedAt: Date?
    @State private var readError: String?
    @State private var writeError: String?
    @State private var busy = false
    @State private var readLifecycle = DirectChat.ReadLifecycle()
    @State private var focusRequest = 0
    @State private var scrollFollow = ChatScrollFollowState()
    @State private var scrollThrottler = ChatScrollThrottler()
    @State private var userScrolling = false
    @State private var prewarmTask: Task<Void, Never>?
    /// Bumped when your message has gone: the chat scrolls to it, whatever was read meanwhile.
    @State private var sentTick = 0
    @State private var changes = false
    @State private var visible = false

    init(app: CompanionAppState, chat: LeadChatModel, id: String, scope: String?) {
        self.app = app
        self.chat = chat
        self.id = id
        self.scope = scope
        if !app.isDemoMode, app.chatScope == scope, let cached = chat.cachedDirectSnapshot(for: id) {
            _snapshot = State(initialValue: cached.snapshot)
            _cachedSavedAt = State(initialValue: cached.savedAt)
            var initialAuthority = DirectChat.Authority()
            initialAuthority.showCached()
            _authority = State(initialValue: initialAuthority)
        }
    }

    private var active: Bool { visible && !changes && phase == .active && app.chatScope == scope && (chat.tab == .threads || (!chat.usesTabs && chat.tab == .lead)) }

    /// Remains true while the system passkey sheet (`app.presentingSystemUI`) is transiently over this conversation on
    /// the foreground app, while immediately turning false on background, tab switch, Changes push, disappear, or Mac switch.
    private var conversationActive: Bool {
        visible && !changes && app.appIsActive && (phase == .active || app.presentingSystemUI)
            && app.chatScope == scope
            && (chat.tab == .threads || (!chat.usesTabs && chat.tab == .lead))
    }

    private var currentAuthorityContext: DirectChat.Authority.Context? {
        authority.currentContext(pairing: scope == app.chatScope ? scope : nil, connectionGeneration: app.connectionGeneration)
    }

    private enum DirectRowItem: Identifiable {
        case prompt(DirectTurn)
        case reply(DirectTurn, streaming: Bool)

        var id: String {
            switch self {
            case .prompt(let turn): return "p-\(turn.id)"
            case .reply(let turn, _): return "r-\(turn.id)"
            }
        }
    }

    var body: some View {
        Group {
            if app.isOffline && snapshot == nil {
                ContentUnavailableView {
                    Label("Mac unreachable", systemImage: "wifi.slash")
                } actions: {
                    Button("Try again") { Task { _ = await app.reconnect(quiet: false) } }.buttonStyle(PillButtonStyle(filled: true))
                }
            } else if let snapshot {
                conversation(snapshot)
            } else if let readError {
                ContentUnavailableView {
                    Label("Chat unavailable", systemImage: "bubble.left")
                } description: { Text(readError) } actions: {
                    Button("Try again") { retryRead() }.buttonStyle(PillButtonStyle(filled: true))
                }
            } else {
                ProgressView()
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .themedGroupedSurface()
        .softTopScrollEdge()
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            if let info = snapshot?.chat {
                ToolbarItem(placement: .principal) {
                    VStack(spacing: 0) {
                        Text(info.title).font(.headline)
                        Text(subtitle(for: info)).font(.caption).foregroundStyle(ToolrollTheme.muted)
                    }.lineLimit(1)
                }
            }
            ToolbarItem(placement: .topBarTrailing) {
                Menu {
                    if let url = DirectChat.url(id, consoleUrl: app.consoleUrl) {
                        Button("Copy Mac link", systemImage: "link") { UIPasteboard.general.url = url }
                    }
                    Button("Copy iPhone link", systemImage: "iphone") { UIPasteboard.general.url = CompanionSystemRoute.direct(id).url }
                } label: {
                    AgentFace(agent: snapshot?.chat.agent ?? "", status: snapshot?.chat.live?.status ?? .unknown, size: 34, badge: false)
                        .frame(width: 44, height: 44)
                }
                .accessibilityLabel("Chat options")
            }
        }
        .composerBar {
            if let snapshot {
                DirectComposerDock(
                    app: app,
                    chat: chat,
                    id: id,
                    snapshot: snapshot,
                    canAct: canAct(on: snapshot),
                    cachedSavedAt: cachedSavedAt,
                    readError: readError,
                    writeError: writeError,
                    focusRequest: focusRequest,
                    onRetryRead: { retryRead() },
                    onSend: { write($0) },
                    onStop: { write(nil) }
                )
            }
        }
        .navigationDestination(isPresented: $changes) { DirectChanges(app: app, chat: chat, id: id, scope: scope) }
        .onAppear {
            visible = true
            hydrateCachedIfNeeded()
            if let snapshot { prewarmMarkdown(for: snapshot) }
            if !app.isDemoMode, app.connection != .connected, !app.isOffline {
                app.startBackgroundReconnect()
            }
            Self.signposter.emitEvent("DirectThreadOpen")
        }
        .onDisappear {
            visible = false
            authority.invalidate()
            scrollThrottler.cancel()
            prewarmTask?.cancel()
            prewarmTask = nil
        }
        .onChange(of: conversationActive) { _, isActive in
            if !isActive { authority.invalidate() }
        }
        .onChange(of: phase) { _, newPhase in
            if newPhase == .background || (newPhase != .active && !app.presentingSystemUI) {
                authority.invalidate()
            }
        }
        .onChange(of: app.connectionGeneration) { _, _ in
            authority.invalidate()
        }
        .onChange(of: app.canRunActions) { _, canRun in
            if !canRun { authority.invalidate() }
        }
        .onChange(of: chat.directAccessGeneration) { _, _ in
            guard let event = chat.lastDirectAccessEvent, event.affects(threadId: id) else { return }
            authority.invalidate()
            snapshot = nil
            cachedSavedAt = nil
            if let refusal = event.refusal {
                readLifecycle.noteRefusal(scope: scope)
                readError = readError ?? refusal.userMessage
            }
        }
        .onChange(of: chat.directListRevision) { _, _ in
            let listed = chat.directList?.contains { $0.id == id } == true
            readLifecycle.noteAccessChanged(currentScope: app.chatScope, threadListedByMac: listed)
        }
        .onChange(of: app.chatScope) { _, currentScope in
            readLifecycle.noteAccessChanged(currentScope: currentScope, threadListedByMac: false)
        }
        .task(id: readTaskID) {
            guard active, app.isDemoMode || app.connection == .connected,
                  scope == app.chatScope, let pairingTicket = chat.ticket(),
                  let capturedContext = currentAuthorityContext
            else { return }
            let readTicket = chat.beginDirectRead()
            do {
                try await DirectChat.follow(pushed: app.pushesThreads, visible: {
                    active && chat.admits(pairingTicket) && chat.admitsDirectRead(readTicket)
                        && scope == app.chatScope && currentAuthorityContext == capturedContext
                }, read: { version in
                    let tag = version ?? authority.readVersion(pushed: app.pushesThreads, for: currentAuthorityContext)
                    let read = try await app.chatFetch(scope: scope) { [id] in try await $0.directRead(id, version: tag) }
                    guard active, !Task.isCancelled,
                          chat.admits(pairingTicket), chat.admitsDirectRead(readTicket),
                          scope == app.chatScope, currentAuthorityContext == capturedContext
                    else { throw CancellationError() }
                    readError = nil
                    return read
                }, update: { next in
                    guard chat.admits(pairingTicket), chat.admitsDirectRead(readTicket), scope == app.chatScope else { return }
                    guard authority.confirm(next, captured: capturedContext, current: currentAuthorityContext, allowEmptyVersion: app.isDemoMode) else {
                        return
                    }
                    snapshot = next
                    cachedSavedAt = Date()
                    readError = nil
                    readLifecycle.noteAuthorizedRead()
                    chat.recordDirectSnapshot(next, readTicket: readTicket, pairingTicket: pairingTicket, scope: scope)
                    prewarmMarkdown(for: next)
                })
            } catch {
                guard !Task.isCancelled else { return }
                guard chat.admits(pairingTicket), scope == app.chatScope else { return }
                authority.invalidate()
                if let refusal = DirectAccessRefusal.of(error, threadId: id) {
                    _ = chat.purgeDirectAccess(refusal, ticket: pairingTicket, scope: scope)
                    snapshot = nil
                    cachedSavedAt = nil
                    readLifecycle.noteRefusal(scope: scope)
                    readError = loadFailureMessage(error)
                } else if active {
                    if snapshot == nil || !app.isOffline {
                        readError = loadFailureMessage(error)
                    }
                }
            }
        }
    }

    private var readTaskID: String? {
        readLifecycle.taskID(
            active: active,
            connected: app.isDemoMode || app.connection == .connected,
            scope: scope,
            connectionGeneration: app.connectionGeneration,
            liveThreadsTick: app.liveThreadsTick,
            refreshTick: app.refreshTick,
            pushesThreads: app.pushesThreads
        )
    }

    private func retryRead() {
        readError = nil
        authority.invalidate()
        readLifecycle.requestManualRetry()
        if !app.isDemoMode && app.connection != .connected {
            Task { _ = await app.reconnect(quiet: false) }
        }
    }

    private func canAct(on value: DirectSnapshot) -> Bool {
        authority.canAct(
            context: currentAuthorityContext,
            connected: app.canRunActions,
            active: conversationActive,
            busy: busy,
            readError: readError,
            readOnly: value.chat.readOnly
        )
    }

    private func subtitle(for info: DirectChatSummary) -> String {
        if !authority.isAuthoritative(for: currentAuthorityContext) && !app.isOffline && readError == nil {
            return "\(info.agent) · Updating…"
        }
        return info.project.isEmpty ? info.agent : "\(info.agent) · \(info.project)"
    }

    private func hydrateCachedIfNeeded() {
        guard snapshot == nil, !app.isDemoMode, app.chatScope == scope,
              let cached = chat.cachedDirectSnapshot(for: id) else { return }
        snapshot = cached.snapshot
        cachedSavedAt = cached.savedAt
        authority.showCached()
    }

    private func rowItems(for value: DirectSnapshot) -> [DirectRowItem] {
        let lastTurnID = value.turns.last?.id
        var items: [DirectRowItem] = []
        items.reserveCapacity(value.turns.count * 2)
        for turn in value.turns {
            items.append(.prompt(turn))
            if !turn.reply.isEmpty {
                let isStreamingTail = value.running && turn.id == lastTurnID
                items.append(.reply(turn, streaming: isStreamingTail))
            }
        }
        return items
    }

    private func prewarmMarkdown(for value: DirectSnapshot) {
        prewarmTask?.cancel()
        let lastTurnID = value.turns.last?.id
        let cacheScope = "direct:\(id)"
        let entries: [(messageId: String, text: String)] = value.turns.reversed().compactMap { turn in
            guard !turn.reply.isEmpty else { return nil }
            if value.running && turn.id == lastTurnID { return nil }
            return (messageId: "\(cacheScope):m\(turn.id)", text: turn.reply)
        }
        guard !entries.isEmpty else { prewarmTask = nil; return }
        prewarmTask = ChatMarkdownCache.shared.prewarm(entries)
    }

    private func conversation(_ value: DirectSnapshot) -> some View {
        let rows = rowItems(for: value)
        return ScrollViewReader { proxy in
            ScrollView {
                LazyVStack(alignment: .leading, spacing: 18) {
                    if value.earlier { Text("Earlier messages are on your Mac.").font(.footnote) }
                    if value.turns.isEmpty { Text("No messages yet.").foregroundStyle(ToolrollTheme.muted) }
                    ForEach(rows) { entry in
                        switch entry {
                        case .prompt(let turn):
                            VStack(alignment: .trailing, spacing: 6) {
                                if let origin = turn.origin {
                                    Text(origin).font(.footnote.weight(.semibold)).foregroundStyle(.secondary)
                                }
                                row(turn.prompt, role: .operatorRole, number: turn.id)
                                if turn.stoppedByUser {
                                    Text("Stopped").font(.footnote).foregroundStyle(ToolrollTheme.muted)
                                } else if let problem = turn.problem {
                                    Text(problem).font(.footnote).foregroundStyle(ToolrollTheme.danger)
                                    if turn.retryable == true && !value.chat.readOnly && turn.id == value.turns.last?.id && !value.held {
                                        Button("Try again") { write(turn.prompt, retry: true) }
                                            .buttonStyle(ThemeButtonStyle(busy: busy)).disabled(!canAct(on: value) || value.running || value.held)
                                    }
                                } else {
                                    MessageReceipt(state: turn.receipt, agent: turn.agent ?? value.chat.agent)
                                }
                            }
                            .frame(maxWidth: .infinity, alignment: .trailing)
                            .id(entry.id)
                        case .reply(let turn, let streaming):
                            VStack(alignment: .leading, spacing: 8) {
                                row(turn.reply, role: .assistant, number: turn.id, agent: turn.agent, streaming: streaming)
                                if turn.truncated { Text("Part of this message is too long to show.").font(.footnote) }
                            }
                            .frame(maxWidth: .infinity, alignment: .leading)
                            .id(entry.id)
                        }
                    }
                    if let waiting = value.waiting {
                        VStack(alignment: .trailing, spacing: 6) {
                            if let origin = value.waitingOrigin {
                                Text(origin).font(.footnote.weight(.semibold)).foregroundStyle(.secondary)
                            }
                            row(waiting, role: .operatorRole, number: -1)
                            if value.held {
                                Text("\(value.holdReason ?? "Message on hold.") It goes out with your next message.")
                                    .font(.footnote).foregroundStyle(ToolrollTheme.muted)
                                Button("Add a message") { focusRequest += 1 }.buttonStyle(ThemeButtonStyle(.secondary))
                            } else {
                                MessageReceipt(state: "sent", agent: value.chat.agent)
                                Text("Waiting for the current reply").font(.footnote).foregroundStyle(.secondary)
                            }
                        }.frame(maxWidth: .infinity, alignment: .trailing)
                    }
                    if value.running && !value.chat.readOnly && !app.isOffline {
                        if value.stopping {
                            Text("Stopping…").font(.footnote)
                        } else if value.chat.live != nil {
                            ThreadSteps(card: ThreadCard(value.chat))
                        } else {
                            Text(value.activity ?? "Working…").font(.footnote)
                        }
                    }
                    if value.chat.changed > 0 {
                        Button { changes = true } label: {
                            HStack(spacing: 6) {
                                Text(value.chat.changed == 1 ? "1 file changed" : "\(value.chat.changed) files changed")
                                Image(systemName: "chevron.right").font(.footnote).opacity(0.7).accessibilityHidden(true)
                            }
                        }
                        .buttonStyle(ThemeButtonStyle(.secondary))
                    }
                    Color.clear.frame(height: 1).id("end")
                }
                .padding(.horizontal, 16)
                .padding(.top, 18)
                .padding(.bottom, 8)
                .containerRelativeFrame(.horizontal, alignment: .leading)
                .modifier(ChatScrollContentProbe(coordinateSpaceName: "directChatScroll"))
            }
            .defaultScrollAnchor(.bottom)
            .modifier(BottomTracker(
                follow: $scrollFollow,
                userScrolling: userScrolling,
                coordinateSpaceName: "directChatScroll",
                onCatchUp: {
                    scrollThrottler.request(throttled: value.running) {
                        guard scrollFollow.followingBottom, !userScrolling else { return }
                        proxy.scrollTo("end", anchor: .bottom)
                    }
                }
            ))
            .modifier(UserScrollTracker(isScrolling: $userScrolling))
            .modifier(EndOvershootFix { proxy.scrollTo("end", anchor: .bottom) })
            .modifier(KeepsEndInView(following: scrollFollow.followingBottom) { proxy.scrollTo("end", anchor: .bottom) })
            .scrollDismissesKeyboard(.interactively)
            .simultaneousGesture(TapGesture().onEnded { dismissKeyboard() })
            .onChange(of: userScrolling) { _, scrolling in
                if scrolling { scrollThrottler.cancel() }
            }
            .onChange(of: value.version) { _, _ in
                guard scrollFollow.noteReplyUpdate(userScrolling: userScrolling) else {
                    scrollThrottler.cancel()
                    return
                }
                scrollThrottler.request(throttled: value.running) {
                    guard scrollFollow.followingBottom, !userScrolling else { return }
                    proxy.scrollTo("end", anchor: .bottom)
                }
            }
            .onChange(of: sentTick) { _, _ in
                guard scrollFollow.noteUserSend() else { return }
                scrollThrottler.reset()
                proxy.scrollTo("end", anchor: .bottom)
            }
            .safeAreaInset(edge: .bottom, spacing: 0) {
                if scrollFollow.showsJumpButton {
                    JumpToLatestButton(newReply: scrollFollow.newReply) {
                        scrollFollow.jumpToBottom()
                        scrollThrottler.reset()
                        proxy.scrollTo("end", anchor: .bottom)
                    }
                    .padding(.top, 8)
                    .padding(.bottom, 4)
                    .frame(maxWidth: .infinity)
                    .background(ToolrollTheme.paper)
                    .overlay(alignment: .top) {
                        LinearGradient(
                            colors: [ToolrollTheme.paper.opacity(0), ToolrollTheme.paper],
                            startPoint: .top,
                            endPoint: .bottom
                        )
                        .frame(height: 14)
                        .offset(y: -14)
                        .allowsHitTesting(false)
                    }
                }
            }
            .refreshable {
                if !app.isDemoMode && app.connection != .connected {
                    _ = await app.reconnect(quiet: false)
                }
                readError = nil
                readLifecycle.requestManualRetry()
            }
        }
    }

    private func row(_ text: String, role: ChatRole, number: Int, agent: String? = nil, streaming: Bool = false) -> some View {
        ChatMessageRow(item: .message(PhoneChatMessage(id: number, role: role, text: text, createdAt: "")),
                       leadName: agent ?? snapshot?.chat.agent ?? "", onOpenTask: { _ in }, onOpenOnMac: { _ in },
                       onRetry: { _ in }, onEdit: { _ in }, onRemove: { _ in }, loader: chat.attachmentLoader,
                       cacheScope: "direct:\(id)", streaming: streaming)
    }

    private func write(_ message: String?, retry: Bool = false) {
        guard let current = snapshot,
              let pairingTicket = chat.ticket(),
              scope == app.chatScope,
              let dispatchGrant = authority.dispatchGrant(
                  context: currentAuthorityContext,
                  connected: app.canRunActions,
                  active: conversationActive,
                  busy: busy,
                  readError: readError,
                  readOnly: current.chat.readOnly
              ),
              !retry || (!current.running && !current.held)
        else { return }
        let validateBeforeDispatch: @MainActor @Sendable () throws -> Void = {
            guard chat.admits(pairingTicket), scope == app.chatScope else {
                throw CompanionMacRoutingError.notActive
            }
            guard authority.admitsDispatch(
                dispatchGrant,
                current: currentAuthorityContext,
                connected: app.canRunActions,
                active: conversationActive,
                readError: readError,
                readOnly: snapshot?.chat.readOnly ?? true
            ) else {
                throw ApprovalLocalRefusal("Conversation updated — check the latest messages and try again.")
            }
        }
        busy = true
        writeError = nil
        Task {
            defer { busy = false }
            do {
                if let message {
                    try await chat.sendDirect(
                        message,
                        thread: id,
                        scope: scope,
                        pairingTicket: pairingTicket,
                        validateBeforeDispatch: validateBeforeDispatch
                    )
                    guard chat.admits(pairingTicket), scope == app.chatScope else { return }
                    let currentDraft = chat.book.drafts["direct:" + id] ?? ""
                    if !retry, currentDraft == message { chat.setDirectDraft("", thread: id) }
                    sentTick += 1
                } else {
                    try validateBeforeDispatch()
                    try await app.chatFetch(scope: scope) { [id] source in
                        try await MainActor.run { try validateBeforeDispatch() }
                        try await source.directStop(id)
                    }
                    guard chat.admits(pairingTicket), scope == app.chatScope else { return }
                }
                readLifecycle.requestRefresh()
            } catch is CancellationError {
            } catch {
                // Revalidate the original pairing ticket BEFORE any error-side effect or purge.
                guard chat.admits(pairingTicket), scope == app.chatScope else { return }
                if let refusal = DirectAccessRefusal.of(error, threadId: id) {
                    _ = chat.purgeDirectAccess(refusal, ticket: pairingTicket, scope: scope)
                    snapshot = nil
                    cachedSavedAt = nil
                    authority.invalidate()
                    readLifecycle.noteRefusal(scope: scope)
                    readError = loadFailureMessage(error)
                    writeError = nil
                } else if let local = error as? ApprovalLocalRefusal {
                    writeError = local.message
                } else {
                    writeError = (error as? CompanionRPCError)?.message ?? loadFailureMessage(error)
                }
            }
        }
    }
}

/// Isolated composer dock so typing in a direct chat's draft never invalidates the virtualized message list.
private struct DirectComposerDock: View {
    let app: CompanionAppState
    let chat: LeadChatModel
    let id: String
    let snapshot: DirectSnapshot
    let canAct: Bool
    let cachedSavedAt: Date?
    let readError: String?
    let writeError: String?
    let focusRequest: Int
    let onRetryRead: () -> Void
    let onSend: (String) -> Void
    let onStop: () -> Void

    private var draft: String { chat.book.drafts["direct:" + id] ?? "" }

    var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            if app.isOffline {
                TimelineView(.periodic(from: .now, by: 30)) { context in
                    HStack(spacing: 8) {
                        Image(systemName: "wifi.slash")
                            .foregroundStyle(ToolrollTheme.muted)
                            .accessibilityHidden(true)
                        Text(offlineText(now: context.date))
                            .foregroundStyle(ToolrollTheme.muted)
                        Spacer(minLength: 0)
                        Button("Retry") { Task { _ = await app.reconnect(quiet: false) } }
                            .buttonStyle(ThemeButtonStyle(.secondary))
                    }
                }
            } else if let readError {
                HStack {
                    Text(readError)
                    Button("Retry", action: onRetryRead).buttonStyle(ThemeButtonStyle(.secondary))
                }
            }
            if let writeError { Text(writeError).foregroundStyle(ToolrollTheme.danger) }
            if !snapshot.chat.readOnly {
                ChatComposer(text: Binding(get: { draft }, set: { chat.setDirectDraft($0, thread: id) }),
                             canSend: canAct, placeholder: snapshot.running ? "Queue a message" : "Message \(snapshot.chat.agent)",
                             onStop: snapshot.running ? onStop : nil, stopping: snapshot.stopping,
                             canStop: canAct, focusRequest: focusRequest,
                             onSend: { onSend(draft) })
            }
        }
        .font(.footnote)
        .composerDock()
    }

    private func offlineText(now: Date) -> String {
        if !draft.isEmpty { return "Offline · Draft not sent" }
        guard let cachedSavedAt else { return "Offline" }
        return "Offline · Updated \(RelativeTime.ago(cachedSavedAt, now: now))"
    }
}

private struct DirectChanges: View {
    let app: CompanionAppState
    let chat: LeadChatModel
    let id: String
    let scope: String?
    @State private var diff: DirectDiff?
    @State private var problem: String?
    @State private var retry = 0

    var body: some View {
        List {
            Group {
                if let diff {
                    Section {
                        ForEach(diff.files, id: \.file) { file in
                            NavigationLink(file.path) { DiffFileView(appState: app, direct: file) }
                        }
                        if diff.files.isEmpty { Text("No preview available.") }
                        if diff.truncated { Text("Only part of the changes could be shown.") }
                    } footer: { Text("Ship or keep the branch on your Mac.") }
                } else if let problem {
                    Text(problem)
                    Button("Try again") {
                        self.problem = nil
                        retry += 1
                    }.buttonStyle(PillButtonStyle(filled: true))
                } else {
                    ProgressView()
                }
            }
            .themedRowSurface()
        }
        .themedGroupedSurface()
        .navigationTitle("Changes")
        .task(id: retry) {
            guard scope == app.chatScope, let pairingTicket = chat.ticket() else { return }
            do {
                let fetched = try await app.chatFetch(scope: scope) { [id] in try await $0.directDiff(id) }
                guard !Task.isCancelled, chat.admits(pairingTicket), scope == app.chatScope else { return }
                diff = fetched
                problem = nil
            } catch {
                guard !Task.isCancelled, chat.admits(pairingTicket), scope == app.chatScope else { return }
                if let refusal = DirectAccessRefusal.of(error, threadId: id) {
                    _ = chat.purgeDirectAccess(refusal, ticket: pairingTicket, scope: scope)
                }
                problem = loadFailureMessage(error)
            }
        }
    }
}
