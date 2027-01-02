import os
import SwiftUI
import ToolrollCompanionCore
import ToolrollSharedUI
import enum ToolrollShared.DirectSecretFailure

@MainActor
private final class DemoDirectTerminalLineBuffer {
    private var line = ""

    func handle(
        _ data: Data,
        threadId: String,
        feed: @escaping @MainActor (Data) -> Void,
        onTurnRecorded: @escaping @MainActor () -> Void
    ) {
        guard let text = String(data: data, encoding: .utf8), !text.isEmpty else { return }
        for scalar in text.unicodeScalars {
            switch scalar.value {
            case 0x0D, 0x0A: // Enter / Return
                let submitted = line
                line = ""
                Task { @MainActor in
                    let reply = await DemoDirectChatBook.shared.recordTerminalLine(threadId: threadId, line: submitted)
                    if !reply.isEmpty { feed(Data(reply.utf8)) }
                    onTurnRecorded()
                }
            case 0x7F, 0x08: // Backspace
                if !line.isEmpty {
                    line.removeLast()
                    feed(Data("\u{08} \u{08}".utf8))
                }
            case 0x03: // Ctrl-C
                line = ""
                feed(Data("^C\r\n❯ ".utf8))
            default:
                let ch = String(scalar)
                line.append(ch)
                feed(Data(ch.utf8))
            }
        }
    }
}

struct DirectChatView: View {
    private static let signposter = OSSignposter(subsystem: "dev.toolroll.ios", category: "DirectChat")

    let app: CompanionAppState
    let chat: LeadChatModel
    let id: String
    let scope: String?
    @Environment(\.scenePhase) private var phase
    @State private var continuation: MacContinuation?
    @State private var transcript = Transcript()
    private var snapshot: DirectSnapshot? {
        get { transcript.value }
        nonmutating set { transcript.replace(newValue) }
    }
    @State private var authority = DirectChat.Authority()
    @State private var cachedSavedAt: Date?
    @State private var readError: String?
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.dynamicTypeSize) private var dynamicType
    @State private var showingTurbo = false
    @State private var turboAction: TurboAction?
    @State private var turboFailure: (action: TurboAction, message: String)?

    @State private var readLifecycle = DirectChat.ReadLifecycle()
    @State private var focusRequest = 0
    @State private var composerFocused = false
    @State private var scrollFollow = ChatScrollFollowModel()
    @State private var scrollThrottler = ChatScrollThrottler()
    @State private var scrollActivity = ScrollActivityFlag()
    @GestureState private var dragging = false
    private var userScrolling: Bool { scrollActivity.isScrolling || dragging }
    @State private var prewarmTask: Task<Void, Never>?
    @State private var changes = false
    @State private var visible = false
    @State private var showingTerminal = false
    @State private var mountedTerminalID: String? = nil
    @State private var waitingToOpenTerminal = false
    @State private var showStartTerminalSheet = false
    @State private var showTerminalAccess = false
    @State private var terminalError: String? = nil
    @State private var demoLineBuffer = DemoDirectTerminalLineBuffer()

    init(app: CompanionAppState, chat: LeadChatModel, id: String, scope: String?) {
        self.app = app
        self.chat = chat
        self.id = id
        self.scope = scope
        if !app.isDemoMode, app.chatScope == scope, let cached = chat.cachedDirectSnapshot(for: id) {
            var initial = Transcript()
            initial.replace(cached.snapshot)
            _transcript = State(initialValue: initial)
            _cachedSavedAt = State(initialValue: cached.savedAt)
            var initialAuthority = DirectChat.Authority()
            initialAuthority.showCached()
            _authority = State(initialValue: initialAuthority)
        }
    }

    private var box: LeadChatModel.DirectBox { chat.directBox(id) }
    private var secrets: ChatSecrets { box.secrets }

    private var headerInfo: DirectChatSummary? {
        guard let scope, scope == app.chatScope else { return nil }
        if let snapshot { return snapshot.chat }
        guard !app.isOffline, readError == nil else { return nil }
        return chat.directItemBox(id).summary
    }

    private var rails: DirectChatGuardrails? {
        guard let rails = snapshot?.guardrails, rails.state != "off" else { return nil }
        return rails
    }

    private var answerFailure: String? {
        guard let failure = turboFailure, case .answer = failure.action, failure.action.matches(rails) else { return nil }
        return failure.message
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

    /// Which confirmed read of the Mac the chat on screen comes from, or nil while it's a saved copy.
    private var confirmedRead: UInt64? {
        authority.isAuthoritative(for: currentAuthorityContext) ? authority.grant?.context.readRevision : nil
    }

    private struct Transcript {
        struct Row: Identifiable {
            let id: String
            let index: Int
            let prompt: Bool
        }

        private(set) var value: DirectSnapshot?
        private(set) var rows: [Row] = []

        static func prompt(_ turn: DirectTurn) -> Bool {
            !turn.prompt.isEmpty || turn.problem != nil || turn.stoppedByUser
        }

        static func reply(_ turn: DirectTurn) -> Bool {
            !turn.reply.isEmpty || turn.secretCard != nil
        }

        mutating func replace(_ next: DirectSnapshot?) {
            defer { value = next }
            guard let next else { rows = []; return }
            if let value, value.turns.count == next.turns.count,
               zip(value.turns, next.turns).allSatisfy({ old, new in
                   old.id == new.id && Self.prompt(old) == Self.prompt(new) && Self.reply(old) == Self.reply(new)
               }) { return }
            rows.removeAll(keepingCapacity: true)
            for (index, turn) in next.turns.enumerated() {
                if Self.prompt(turn) { rows.append(Row(id: "p-\(turn.id)", index: index, prompt: true)) }
                if Self.reply(turn) { rows.append(Row(id: "r-\(turn.id)", index: index, prompt: false)) }
            }
        }
    }

    var body: some View {
        GeometryReader { pane in
            ZStack {
                chatLayer
                terminalLayer
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity)
            .composerBar { directComposerBar(availableHeight: pane.size.height) }
        }
        .navigationBarTitleDisplayMode(.inline)
        .toolbar { directToolbar }
        .sheet(item: $continuation) { review in
            MacContinuationSheet(review: review, app: app, chat: chat)
        }
        .sheet(isPresented: $showingTurbo) {
            if let rails, let snapshot {
                TurboModeSheet(rails: rails, enabled: canAct(on: snapshot), saving: turboAction != nil,
                               error: answerFailure == nil ? turboFailure?.message ?? readError : readError, change: performTurbo, load: loadSteps)
            }
        }
        .onChange(of: rails == nil) { _, absent in
            if absent { showingTurbo = false }
        }
        .sheet(isPresented: $showStartTerminalSheet) { startTerminalSheet }
        .sheet(isPresented: $showTerminalAccess, onDismiss: { readLifecycle.requestRefresh() }) {
            SettingsView(appState: app, initialPage: .terminals)
        }
        .onChange(of: snapshot?.sessionView) { _, nextView in
            syncMountedTerminal(nextView)
        }
        .onChange(of: snapshot?.running) { wasRunning, isRunning in
            if wasRunning == true, isRunning == false, waitingToOpenTerminal {
                waitingToOpenTerminal = false
                requestOpenTerminal()
            }
        }
        .navigationDestination(isPresented: $changes) {
            DirectChanges(app: app, chat: chat, id: id, scope: scope, readOnly: snapshot?.chat.readOnly != false) {
                changes = false
                focusRequest += 1
            }
        }
        .onAppear {
            visible = true
            hydrateCachedIfNeeded()
            placeSecretCard()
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
        .onChange(of: snapshot?.version) { _, _ in placeSecretCard() }
        .onChange(of: box.sent) { _, _ in
            placeSecretCard()
            readLifecycle.requestRefresh()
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
        .background(VisibleThread(app: app, opening: active && confirmedRead != nil && readError == nil &&
            !showingTerminal && !showingTurbo && !showStartTerminalSheet && snapshot?.chat.id == id ? snapshot?.opening : nil))
        .task(id: readTaskID) { await followDirectRead() }
    }

    @ViewBuilder
    private var chatLayer: some View {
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
                ConversationSkeleton()
                    .transition(.opacity)
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .themedGroupedSurface()
        .softTopScrollEdge()
        .animation(ToolrollMotion.quick(reduceMotion: reduceMotion), value: snapshot == nil)
        .opacity(showingTerminal ? 0 : 1)
        .allowsHitTesting(!showingTerminal)
        .accessibilityHidden(showingTerminal)
    }

    @ViewBuilder
    private var terminalLayer: some View {
        if let termID = mountedTerminalID {
            InteractiveTerminalScreen(
                store: app.phoneTerminals,
                sessionID: termID,
                direction: .fullWidth,
                onReturnToChat: {
                    showingTerminal = false
                    readLifecycle.requestRefresh()
                    Task { await chat.readDirectList(pushed: true) }
                },
                onEndDirectTerminal: {
                    try await endDirectTerminal(termID)
                },
                onDemoInput: app.isDemoMode ? { data, feed in
                    demoLineBuffer.handle(data, threadId: id, feed: { bytes in
                        app.phoneTerminals.appendDemoTranscript(terminalId: termID, data: bytes)
                        feed(bytes)
                    }) {
                        readLifecycle.requestRefresh()
                        Task { await chat.readDirectList(pushed: true) }
                    }
                } : nil,
                isActiveInContainer: showingTerminal
            )
            .frame(maxWidth: .infinity, maxHeight: .infinity)
            .opacity(showingTerminal ? 1 : 0)
            .allowsHitTesting(showingTerminal)
            .accessibilityHidden(!showingTerminal)
        }
    }

    @ToolbarContentBuilder
    private var directToolbar: some ToolbarContent {
        if !showingTerminal, let info = headerInfo {
            ToolbarItem(placement: .principal) {
                SessionTitle { unlocked in
                    if let rails {
                        Button { showingTurbo = true } label: {
                            if unlocked {
                                Text(info.title).font(.headline).lineLimit(1)
                            } else {
                                ThreadBarTitle(mark: info.agent.lowercased(), title: info.title, details: [info.project, rails.line])
                                    .frame(minHeight: 44)
                                    .contentShape(Rectangle())
                            }
                        }
                        .buttonStyle(.plain)
                        .accessibilityLabel(rails.line)
                        .accessibilityValue(info.title)
                        .accessibilityHint("Show Turbo mode details")
                    } else if unlocked {
                        Text(info.title).font(.headline).lineLimit(1)
                    } else {
                        ThreadBarTitle(mark: info.agent.lowercased(), title: info.title, details: [info.project, subtitleAgent(for: info)])
                    }
                }
            }
        }
        if !showingTerminal, snapshot?.sessionView?.offersTerminal == true {
            ToolbarItem(placement: .topBarTrailing) {
                Button {
                    requestOpenTerminal()
                } label: {
                    Image(systemName: "terminal")
                        .frame(width: 44, height: 44)
                        .contentShape(Rectangle())
                }
                .accessibilityLabel("Terminal")
                .accessibilityIdentifier("direct.terminal")
            }
        }
        if !showingTerminal {
            ToolbarItem(placement: .topBarTrailing) {
                Menu {
                    if app.hasSeveralMacs, !app.isDemoMode, let scope, let value = snapshot,
                       value.chat.id == id, app.chatScope == scope, app.macFeatures?.contains("chat.direct.move.v1") == true,
                       !value.chat.readOnly || value.chat.title.hasPrefix("Move saved · ") {
                        Menu(value.chat.readOnly ? "Retry move" : "Move chat", systemImage: "arrow.right.square") {
                            ForEach(app.macs.filter { $0.scope != scope }) { mac in
                                Button(mac.displayLabel, systemImage: ChatMoveDestination.symbol(for: mac.displayLabel)) {
                                    app.directMove = DirectMove(source: scope, target: mac, thread: id, project: value.chat.project)
                                }
                            }
                        }
                        .disabled(value.running || value.stopping || !app.canRunActions || readError != nil)
                    } else if app.hasSeveralMacs, !app.isDemoMode, let scope, let value = snapshot,
                              value.chat.id == id, app.chatScope == scope, !value.chat.readOnly {
                        MacContinuationMenu(app: app) { mac in
                            let messages = value.turns.suffix(12).flatMap { turn -> [PhoneChatMessage] in
                                guard turn.secretCard == nil else { return [] }
                                return [
                                    PhoneChatMessage(id: turn.id, role: .operatorRole, text: turn.prompt, createdAt: ""),
                                    PhoneChatMessage(id: turn.id, role: .assistant, text: turn.reply, truncated: turn.truncated, createdAt: "")
                                ]
                            }
                            continuation = MacContinuation(mac: mac, scope: scope, messages: messages,
                                source: app.workspaceLabel + " · " + value.chat.project, current: {
                                    guard let latest = self.snapshot, latest.chat.id == id, latest.version == value.version,
                                          !latest.running, !latest.stopping else { return false }
                                    return canAct(on: latest)
                                })
                        }
                    }
                    if let rails, rails.governed, rails.canPause, let snapshot {
                        Button("Pause Turbo mode", systemImage: "pause") { performTurbo(.pause) }
                            .disabled(!canAct(on: snapshot) || turboAction != nil)
                    }
                    if app.phoneTerminals.offersSettings {
                        Button("Terminal access", systemImage: "terminal") { showTerminalAccess = true }
                    }
                    if let url = DirectChat.url(id, consoleUrl: app.consoleUrl) {
                        Button("Copy Mac link", systemImage: "link") { UIPasteboard.general.url = url }
                    }
                    Button("Copy iPhone link", systemImage: "iphone") { UIPasteboard.general.url = CompanionSystemRoute.direct(id).url }
                } label: {
                    AgentFace(agent: headerInfo?.agent ?? "", status: rails?.pending.first != nil ? .asking : snapshot?.chat.live?.status ?? .unknown, size: 34, badge: false)
                        .frame(width: 44, height: 44)
                }
                .accessibilityLabel("Chat options")
            }
        }
    }

    @ViewBuilder
    private func directComposerBar(availableHeight: CGFloat) -> some View {
        if !showingTerminal, let snapshot {
            DirectComposerDock(
                app: app,
                chat: chat,
                id: id,
                snapshot: snapshot,
                canAct: canAct(on: snapshot),
                cachedSavedAt: cachedSavedAt,
                readError: readError,
                writeError: box.error ?? terminalError ?? (answerFailure == nil && !showingTurbo ? turboFailure?.message : nil),
                pending: rails?.governed == true ? rails?.pending ?? [] : [],
                availableHeight: availableHeight,
                turboBusy: turboAction != nil,
                turboError: answerFailure,
                onAnswer: performTurbo,
                waitingToOpenTerminal: waitingToOpenTerminal || snapshot.sessionView?.isWaitingToSwitch == true,
                focusRequest: focusRequest,
                focusChanged: { composerFocused = $0 },
                onRetryRead: { retryRead() },
                secrets: secrets,
                writing: box.busy,
                onSaveKey: savePasted,
                onSendAnyway: { question in write(question.sent, anyway: question) },
                onSend: { send($0) },
                onStop: { write(nil) },
                onOpenTerminal: { requestOpenTerminal() },
                onCancelWaitingTerminal: { waitingToOpenTerminal = false }
            )
        }
    }

    @ViewBuilder
    private var startTerminalSheet: some View {
        if let snapshot {
            DirectTerminalStartSheet(
                app: app,
                threadID: id,
                snapshot: snapshot,
                scope: scope
            ) { outcome in
                showStartTerminalSheet = false
                switch outcome {
                case .started(let termID):
                    if app.isDemoMode {
                        _ = app.phoneTerminals.ensureDemoDirectChatSession(
                            terminalId: termID,
                            projectName: snapshot.chat.project
                        )
                    }
                    mountedTerminalID = termID
                    showingTerminal = true
                    terminalError = nil
                    readLifecycle.requestRefresh()
                case .waiting:
                    waitingToOpenTerminal = true
                    terminalError = nil
                }
            }
        }
    }

    private func syncMountedTerminal(_ nextView: SessionView?) {
        guard let nextView else { return }
        if let openID = nextView.activeTerminalId {
            if app.isDemoMode, let snap = snapshot {
                _ = app.phoneTerminals.ensureDemoDirectChatSession(
                    terminalId: openID,
                    projectName: snap.chat.project
                )
            }
            mountedTerminalID = openID
        } else if !nextView.open {
            mountedTerminalID = nil
            showingTerminal = false
        }
    }

    private func followDirectRead() async {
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
                let previous = snapshot
                snapshot = next
                cachedSavedAt = Date()
                readError = nil
                readLifecycle.noteAuthorizedRead()
                chat.recordDirectSnapshot(next, readTicket: readTicket, pairingTicket: pairingTicket, scope: scope)
                prewarmMarkdown(for: next, previous: previous)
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

    private func requestOpenTerminal() {
        guard let current = snapshot, let sv = current.sessionView, sv.offersTerminal else { return }
        dismissKeyboard()
        terminalError = nil
        if let openID = sv.activeTerminalId {
            if app.isDemoMode {
                _ = app.phoneTerminals.ensureDemoDirectChatSession(terminalId: openID, projectName: current.chat.project)
                mountedTerminalID = openID
                showingTerminal = true
                return
            }
            mountedTerminalID = openID
            showingTerminal = true
            if app.phoneTerminals.session(id: openID) == nil {
                Task { await app.phoneTerminals.refresh() }
            }
            return
        }
        if current.running || sv.isWaitingToSwitch {
            waitingToOpenTerminal = true
            return
        }
        showStartTerminalSheet = true
    }

    private func endDirectTerminal(_ termID: String) async throws {
        if app.isDemoMode {
            _ = try await DemoDirectChatBook.shared.closeTerminal(id)
            app.phoneTerminals.removeDemoDirectChatSession(terminalId: termID)
            mountedTerminalID = nil
            showingTerminal = false
            readLifecycle.requestRefresh()
            await chat.readDirectList(pushed: true)
            return
        }
        _ = try await app.chatFetch(scope: scope) { [id] in try await $0.directTerminalClose(id) }
        mountedTerminalID = nil
        showingTerminal = false
        readLifecycle.requestRefresh()
        await app.phoneTerminals.refresh()
        await chat.readDirectList(pushed: true)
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
            busy: box.busy,
            readError: readError,
            readOnly: value.chat.readOnly
        )
    }

    private func subtitleAgent(for info: DirectChatSummary) -> String {
        if !authority.isAuthoritative(for: currentAuthorityContext) && !app.isOffline && readError == nil {
            return "\(info.agent) · Updating…"
        }
        return info.agent
    }

    private func hydrateCachedIfNeeded() {
        guard snapshot == nil, !app.isDemoMode, app.chatScope == scope,
              let cached = chat.cachedDirectSnapshot(for: id) else { return }
        snapshot = cached.snapshot
        cachedSavedAt = cached.savedAt
        authority.showCached()
    }

    private func prewarmMarkdown(for value: DirectSnapshot, previous: DirectSnapshot? = nil) {
        let lastTurnID = value.turns.last?.id
        let cacheScope = "direct:\(id)"
        let entries: [(messageId: String, text: String)] = value.turns.enumerated().reversed().compactMap { index, turn in
            if let previous, previous.turns.indices.contains(index),
               !(previous.running && index == previous.turns.count - 1),
               previous.turns[index].id == turn.id, previous.turns[index].reply == turn.reply { return nil }
            guard !turn.reply.isEmpty else { return nil }
            if value.running && turn.id == lastTurnID { return nil }
            return (messageId: "\(cacheScope):m\(turn.id)", text: turn.reply)
        }
        guard !entries.isEmpty else { return }
        prewarmTask?.cancel()
        prewarmTask = ChatMarkdownCache.shared.prewarm(entries)
    }

    private func conversation(_ value: DirectSnapshot) -> some View {
        let rows = transcript.rows
        return ScrollViewReader { proxy in
            ScrollView {
                // Not lazy: the Mac sends at most 40 turns, and a lazy list guesses the height of rows it hasn't drawn. At the
                // largest text a row at the edge was drawn, dropped for its real height and drawn again without end: a frozen app.
                VStack(alignment: .leading, spacing: 18) {
                    if value.earlier { Text("Earlier messages are on your Mac.").font(.footnote) }
                    if value.turns.isEmpty { Text("No messages yet.").foregroundStyle(ToolrollTheme.muted) }
                    ForEach(rows) { entry in
                        let turn = value.turns[entry.index]
                        if entry.prompt {
                            VStack(alignment: .trailing, spacing: 6) {
                                // Toolroll's own follow-up to a decision has no words of yours, only what became of it.
                                if !turn.prompt.isEmpty {
                                    if let origin = turn.origin {
                                        Text(origin).font(.footnote.weight(.semibold)).foregroundStyle(.secondary)
                                    }
                                    row(turn.prompt, role: .operatorRole, number: turn.id)
                                }
                                if turn.stoppedByUser {
                                    Text("Stopped").font(.footnote).foregroundStyle(ToolrollTheme.muted)
                                } else if let problem = turn.problem {
                                    Text(problem).font(.footnote).foregroundStyle(ToolrollTheme.danger)
                                    if let patch = turn.failedPatch {
                                        DisclosureGroup("Changes before the error") {
                                            ScrollView([.horizontal, .vertical]) {
                                                Text(verbatim: patch).font(.footnote.monospaced()).textSelection(.enabled)
                                            }
                                            .frame(minHeight: 140, maxHeight: 320)
                                        }
                                        .frame(minHeight: 44)
                                    }
                                    if turn.retryable == true && !turn.prompt.isEmpty && !value.chat.readOnly && turn.id == value.turns.last?.id && !value.held {
                                        Button("Try again") { write(turn.prompt, retry: true) }
                                            .buttonStyle(ThemeButtonStyle(busy: box.busy)).disabled(!canAct(on: value) || value.running || value.held)
                                    }
                                } else {
                                    MessageReceipt(state: turn.receipt, agent: turn.agent ?? value.chat.agent)
                                }
                            }
                            .frame(maxWidth: .infinity, alignment: turn.prompt.isEmpty ? .leading : .trailing)
                            .id(entry.id)
                        } else {
                            let streaming = value.running && entry.index == value.turns.count - 1
                            VStack(alignment: .leading, spacing: 8) {
                                if !turn.reply.isEmpty {
                                    row(turn.reply, role: .assistant, number: turn.id, agent: turn.agent, streaming: streaming)
                                }
                                if let card = turn.secretCard, let turnID = turn.turnId {
                                    let opened = secrets.entry(for: turnID)
                                    DirectSecretView(card: card, turn: turnID, session: app.connectionGeneration, read: confirmedRead,
                                                     enabled: canAct(on: value) && !showingTerminal &&
                                                     app.macFeatures?.contains(DirectChat.secretFeature) == true, opened: opened, refresh: recheckSecret,
                                                     choices: onePassword(turn)) { take in
                                        try await answerSecret(turn, take: take)
                                    }
                                    // An update can bring the card before the answer that says it was opened here.
                                    .id(card.id + (opened == nil ? "" : "-mine"))
                                }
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
                        } else if value.guardrails?.pending.first != nil {
                            HStack(spacing: 6) {
                                StatusGlyph(.needs)
                                Text("Needs you").font(.footnote)
                            }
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
                    VStack(spacing: 0) {
                        CanvasPageCards(app: app, place: .thread(id), running: value.running, readOnly: value.chat.readOnly,
                                        composerFocused: composerFocused, focusComposer: { focusRequest += 1 })
                            .id(app.canvasSession + id)
                            #if DEBUG
                            .background {
                                if ProcessInfo.processInfo.arguments.contains("--sample-chat-keyboard") { ChatKeyboardProbe() }
                            }
                            #endif
                        // Scrolled to, it leaves nothing below: stopping short of the end reads as the person scrolling up.
                        Color.clear.frame(height: 9).id("end")
                    }
                }
                .pageGutter()
                .padding(.top, 18)
                .frame(maxWidth: .infinity, alignment: .leading)
                .modifier(ChatScrollContentProbe(coordinateSpaceName: "directChatScroll"))
            }
            .modifier(EndAnchor(following: scrollFollow.followingBottom && !dragging, activity: scrollActivity))
            .modifier(BottomTracker(
                follow: Bindable(scrollFollow).state,
                userScrolling: { userScrolling },
                shelfResizing: { app.shelfResizing },
                coordinateSpaceName: "directChatScroll",
                onResize: { proxy.scrollTo("end", anchor: .bottom) },
                onCatchUp: {
                    scrollThrottler.request(throttled: value.running) {
                        guard scrollFollow.followingBottom, !userScrolling else { return }
                        proxy.scrollTo("end", anchor: .bottom)
                    }
                }
            ))
            .modifier(UserScrollTracker(scrollActivity: scrollActivity, dragging: $dragging) {
                scrollThrottler.cancel()
            })
            .scrollPauseGate(app.scrollGate, surface: "direct:\(id)")
            .modifier(EndOvershootFix { proxy.scrollTo("end", anchor: .bottom) })
            .scrollDismissesKeyboard(.interactively)
            .simultaneousGesture(TapGesture().onEnded {
                if value.turns.last?.secretCard == nil || value.turns.last?.secretCard?.result != nil { dismissKeyboard() }
            })
            .onDisappear { scrollThrottler.cancel() }
            .onChange(of: dragging) { _, scrolling in
                if scrolling { scrollThrottler.cancel() }
            }
            .onChange(of: value.version) { _, _ in
                guard scrollFollow.state.noteReplyUpdate(userScrolling: userScrolling) else {
                    scrollThrottler.cancel()
                    return
                }
                scrollThrottler.request(throttled: value.running) {
                    guard scrollFollow.followingBottom, !userScrolling else { return }
                    proxy.scrollTo("end", anchor: .bottom)
                }
            }
            .onChange(of: box.sent) { _, _ in
                guard !userScrolling, scrollFollow.state.noteUserSend() else { return }
                scrollThrottler.reset()
                proxy.scrollTo("end", anchor: .bottom)
            }
            .overlay(alignment: .bottom) {
                LeadJumpButtonOverlay(scrollFollow: scrollFollow, hasItems: true, scrolling: { userScrolling }) {
                    scrollFollow.state.jumpToBottom()
                    scrollThrottler.reset()
                    withAnimation(ToolrollMotion.page(reduceMotion: reduceMotion || userScrolling)) {
                        proxy.scrollTo("end", anchor: .bottom)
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
                       leadName: agent ?? snapshot?.chat.agent ?? "", onOpenTask: { _ in },
                       onRetry: { _ in }, onEdit: { _ in }, onRemove: { _ in }, loader: chat.attachmentLoader,
                       cacheScope: "direct:\(id)", streaming: streaming)
            .equatable()
    }

    private func loadSteps(before: Int?) async throws -> DirectChatStepsResponse {
        guard let ticket = chat.ticket(), scope == app.chatScope else { throw CompanionMacRoutingError.notActive }
        do {
            let page = try await app.chatFetch(scope: scope) { [id] in try await $0.directSteps(id, before: before) }
            guard chat.admits(ticket), scope == app.chatScope else { throw CancellationError() }
            return page
        } catch {
            guard chat.admits(ticket), scope == app.chatScope else { throw CancellationError() }
            if let refusal = DirectAccessRefusal.of(error, threadId: id) {
                _ = chat.purgeDirectAccess(refusal, ticket: ticket, scope: scope)
            }
            throw error
        }
    }

    private func answerSecret(_ turn: DirectTurn, take: @MainActor () throws -> [String: String]) async throws {
        try await withSecret(turn) { source, validate in
            var fields = try take()
            fields["threadId"] = id
            do {
                fields["secretProof"] = try await app.secretProof("chat.direct.secret", fields, source: source)
            } catch {
                try validate()
                throw DirectSecretFailure.unlock
            }
            try validate()
            let box = box
            box.busy = true
            defer { box.busy = false }
            try await source.directSecret(id, fields: fields)
        }
    }

    private func onePassword(_ turn: DirectTurn) -> OnePasswordList.Load? {
        guard app.macFeatures?.contains(DirectChat.onePasswordFeature) == true else { return nil }
        return { try await listOnePassword(turn, item: $0) }
    }

    /// 1Password's names are as private as the answer, so the Mac wants the same passkey for them.
    private func listOnePassword(_ turn: DirectTurn, item: DirectChatSecretChoice?) async throws -> [DirectChatSecretChoice] {
        guard let stable = turn.turnId, let card = turn.secretCard else { throw DirectSecretFailure.changed }
        var found: [DirectChatSecretChoice] = []
        try await withSecret(turn, answers: false) { source, validate in
            var fields = ["threadId": id, "turn": stable, "secretCard": card.id]
            fields["secretRef"] = item?.id
            let proof = try await app.secretProof("chat.direct.secret.choices", fields, source: source)
            try validate()
            found = try await source.directSecretChoices(id, turn: stable, secretCard: card.id, item: item?.id, proof: proof)
        }
        return found
    }

    private func withSecret(_ turn: DirectTurn, answers: Bool = true, _ send: @MainActor (LiveCompanionSource, @MainActor () throws -> Void) async throws -> Void) async throws {
        let mac = app.sessionTicket()
        guard let session = app.currentSession(mac), let ticket = chat.ticket(), let grant = authority.grant,
              !app.isDemoMode, app.macFeatures?.contains(DirectChat.secretFeature) == true else { throw DirectSecretFailure.changed }
        func validate() throws {
            try Task.checkCancellation()
            guard chat.admits(ticket), app.currentSession(mac) === session, !showingTerminal, !box.busy,
                  let current = snapshot, current.chat.id == id, current.turns.last?.turnId == turn.turnId,
                  current.turns.last?.secretCard == turn.secretCard,
                  authority.admitsDispatch(grant, current: currentAuthorityContext, connected: app.canRunActions,
                                           active: conversationActive, readError: readError, readOnly: current.chat.readOnly)
            else { throw DirectSecretFailure.changed }
        }
        // Once an answer went out, or the chat moved on under it, the next read says what became of the request. A passkey
        // sheet that was only dismissed changes nothing here, so what was typed stays.
        var asksAgain = false
        defer {
            if asksAgain, chat.admits(ticket), app.currentSession(mac) === session {
                authority.invalidate()
                readLifecycle.requestRefresh()
            }
        }
        do {
            try app.beginPhoneWrite()
            defer { app.finishPhoneWrite(session, ticket: mac, asked: false) }
            if app.supportsChangeSessions {
                try validate()
                try await send(session.source, validate)
                asksAgain = answers
                return
            }
            try await DirectChat.answerSecret(alwaysAsk: true, windowOpen: {
                let owed = session.lockOwed
                guard await app.windowSafe(session), !owed, app.approvalsUnlockedUntil(now: Date()) != nil else { return false }
                // The kept window may have ended on the Mac, and the value can only be taken once.
                await app.refreshPasskeyStatus()
                return app.approvalsUnlockedUntil(now: Date()) != nil
            }, unlock: {
                try await app.unlockApprovalsNow(ticket: mac, session: session)
                guard !session.lockOwed else { throw DirectSecretFailure.unlock }
            }, validate: validate, send: {
                asksAgain = answers
                try await send(session.source, validate)
            }, forgetWindow: { app.forgetApprovalsWindow(session, ticket: mac) },
               relock: { app.closeAskedWindow(session, ticket: mac) })
        } catch DirectSecretFailure.changed {
            asksAgain = true
            throw DirectSecretFailure.changed
        }
    }

    /// "Check again" on an answer nobody heard back about: reconnect if needed, then read the chat afresh.
    private func recheckSecret() async {
        if app.connection != .connected, !(await app.reconnect(quiet: false)) { return }
        retryRead()
    }

    private func performTurbo(_ action: TurboAction) {
        guard turboAction == nil, let snapshot, canAct(on: snapshot), action.matches(rails),
              let grant = authority.grant, let ticket = chat.ticket(), scope == app.chatScope else { return }
        let mac = app.sessionTicket()
        let session = app.currentSession(mac)
        let demo = app.isDemoMode
        func ownsChat() -> Bool {
            chat.admits(ticket) && app.chatScope == scope && app.isDemoMode == demo
                && (demo || (session != nil && app.currentSession(mac) === session))
        }
        func validate() throws {
            guard ownsChat(), !showingTerminal, action.matches(rails),
                  authority.admitsDispatch(grant, current: currentAuthorityContext, connected: app.canRunActions,
                                           active: conversationActive, readError: readError,
                                           readOnly: self.snapshot?.chat.readOnly ?? true)
            else { throw ApprovalLocalRefusal("The chat changed. Check the latest request.") }
        }
        guard (try? app.beginPhoneWrite()) != nil else { return }
        let asked = app.alwaysAsk
        turboAction = action
        turboFailure = nil
        Task {
            defer { turboAction = nil; app.finishPhoneWrite(session, ticket: mac, asked: asked) }
            do {
                try await action.perform(unlocked: {
                    if demo { return true }
                    let owedLock = session?.lockOwed == true
                    guard await app.windowSafe(session), !app.alwaysAsk, !owedLock else { return false }
                    return app.approvalsUnlockedUntil(now: Date()) != nil
                }, unlock: {
                    try validate()
                    guard let session else { throw CompanionMacRoutingError.notActive }
                    if app.supportsPhoneActs {
                        guard await app.windowSafe(session) else { throw CancellationError() }
                    } else {
                        try await app.unlockApprovalsNow(ticket: mac, session: session)
                    }
                }, send: { answer in
                    try validate()
                    if demo {
                        try await app.chatFetch(scope: scope) { [id] in try await $0.directTurbo(id, action: answer) }
                    } else if let session {
                        // No transport replay of an ambiguous write. Only an explicit step-up retries.
                        try await session.source.directTurbo(id, action: answer)
                    } else {
                        throw CompanionMacRoutingError.notActive
                    }
                })
                guard ownsChat() else { return }
                UINotificationFeedbackGenerator().notificationOccurred(.success)
            } catch is CancellationError {
                return
            } catch {
                guard ownsChat() else { return }
                if let refusal = DirectAccessRefusal.of(error, threadId: id) {
                    _ = chat.purgeDirectAccess(refusal, ticket: ticket, scope: scope)
                    return
                }
                let message = (error as? CompanionRPCError)?.message
                    ?? (error as? ApprovalLocalRefusal)?.message ?? loadFailureMessage(error)
                turboFailure = (action, message)
            }
            authority.invalidate()
            readLifecycle.requestRefresh()
            if case .answer = action {
                Task {
                    guard ownsChat() else { return }
                    await app.loadInbox(.all, quiet: true)
                }
            }
        }
    }

    private var draft: String { chat.book.drafts["direct:" + id] ?? "" }

    private func setDraft(_ text: String) {
        chat.setDirectDraft(text, thread: id)
        secrets.edited(text)
    }

    /// The box's words. Whatever follows a `/secret` name may be the value, so it goes before anything is sent.
    private func send(_ text: String) {
        let command = SecretText.command(text), message = command?.text ?? SecretText.plainLines(text)
        if message != text { setDraft(message) }
        guard let command else { return write(message) }
        if app.isDemoMode { box.error = "Connect your Mac to add a secret." }
        else if command.long { box.error = DirectSecretFailure.name.rawValue }
        else if !asksAboutKeys { box.error = "Update Toolroll on your Mac to add a secret here." }
        else { openSecret(command.text, from: message) }
    }

    private var asksAboutKeys: Bool { !app.isDemoMode && app.macFeatures?.contains(DirectChat.secretEntryFeature) == true }

    private func savePasted() {
        let from = draft
        guard secrets.question(for: from) != nil, let cut = secrets.cut() else { return }
        guard let name = cut.name else {
            setDraft(cut.rest)
            focusRequest += 1
            return
        }
        openSecret("/secret " + name, from: from, cut: cut)
    }

    /// The box keeps the message until the card is on screen. Asked again before that, it looks for the same card.
    private func openSecret(_ command: String, from: String, cut: ChatSecrets.Cut? = nil) {
        if secrets.awaits(from) { retryRead() } else { write(command, card: (from, cut)) }
    }

    private func placeSecretCard() {
        guard let turn = secrets.expected, snapshot?.turns.contains(where: { $0.turnId == turn && $0.secretCard != nil }) == true,
              let rest = secrets.shown(draft: draft) else { return }
        setDraft(rest)
    }

    private func write(_ message: String?, retry: Bool = false, anyway: ChatSecrets.Question? = nil,
                       card: (from: String, cut: ChatSecrets.Cut?)? = nil) {
        guard let current = snapshot,
              let pairingTicket = chat.ticket(),
              scope == app.chatScope,
              let dispatchGrant = authority.dispatchGrant(
                  context: currentAuthorityContext,
                  connected: app.canRunActions,
                  active: conversationActive,
                  busy: box.busy,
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
        let box = box, secrets = box.secrets
        box.busy = true
        box.error = nil
        Task {
            defer { box.busy = false }
            do {
                if let message {
                    if !retry, card == nil, let quotes = chat.book.directQuotes?[id], !quotes.isEmpty {
                        let latest = try await app.chatFetch(scope: scope) { [id] in try await $0.directDiff(id) }
                        try validateBeforeDispatch()
                        guard chat.book.drafts["direct:" + id] == message else { return }
                        let checked = chat.book.checkingQuotes(in: message, thread: id, latest: latest)
                        if checked != message {
                            chat.setDirectDraft(checked, thread: id)
                            box.error = "The diff changed. Review your message before sending."
                            return
                        }
                    }
                    let sent = try await chat.sendDirect(
                        message,
                        thread: id,
                        scope: scope,
                        pairingTicket: pairingTicket,
                        asking: retry || !asksAboutKeys ? nil : DirectChat.Asking(sendAnyway: anyway?.sendAnyway),
                        request: anyway?.request,
                        validateBeforeDispatch: validateBeforeDispatch
                    )
                    guard chat.admits(pairingTicket), scope == app.chatScope else { return }
                    if let pasted = PastedSecret(sent.reply) {
                        chat.holdDirectDraft(id)
                        secrets.ask(pasted, draft: message, sent: message, request: sent.request)
                        if draft != message { box.error = pasted.words }
                        return
                    }
                    if let card {
                        if let turn = sent.reply.turnId { secrets.opened(turn: turn, from: card.from, cut: card.cut) }
                        placeSecretCard()
                    } else if !retry, draft == message { setDraft("") }
                    box.sent += 1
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
                    box.error = nil
                } else if let local = error as? ApprovalLocalRefusal {
                    box.error = local.message
                } else {
                    box.error = (error as? CompanionRPCError)?.message ?? loadFailureMessage(error)
                }
            }
        }
    }
}

/// Isolated composer dock so typing in a direct chat's draft never invalidates the virtualized message list.
private struct DirectComposerDock: View {
    @Environment(\.liveShelfHeight) private var shelfLimit
    let app: CompanionAppState
    let chat: LeadChatModel
    let id: String
    let snapshot: DirectSnapshot
    let canAct: Bool
    let cachedSavedAt: Date?
    let readError: String?
    let writeError: String?
    let pending: [TurboRequest]
    let availableHeight: CGFloat
    let turboBusy: Bool
    let turboError: String?
    let onAnswer: (TurboAction) -> Void
    let waitingToOpenTerminal: Bool
    let focusRequest: Int
    let focusChanged: (Bool) -> Void
    let onRetryRead: () -> Void
    let secrets: ChatSecrets
    let writing: Bool
    let onSaveKey: () -> Void
    let onSendAnyway: (ChatSecrets.Question) -> Void
    let onSend: (String) -> Void
    let onStop: () -> Void
    let onOpenTerminal: () -> Void
    let onCancelWaitingTerminal: () -> Void

    private var draft: String { chat.book.drafts["direct:" + id] ?? "" }
    @State private var slashDismissed: String? = nil

    private var slashMatches: [SlashCommandItem] {
        guard slashDismissed != draft, let q = SlashCommandItem.query(in: draft) else { return [] }
        var catalog = SlashCommandItem.directChatFallback
        if snapshot.sessionView?.offersTerminal == true {
            catalog.append(SlashCommandItem(name: "terminal", description: "Switch to the live terminal for this chat", kind: .workspace, opensInTerminal: true))
        }
        return SlashCommandItem.filter(catalog, query: q)
    }

    private func pickSlash(_ item: SlashCommandItem) {
        slashDismissed = nil
        if item.name == "terminal" {
            chat.setDirectDraft("", thread: id)
            onOpenTerminal()
            return
        }
        if item.opensInTerminal {
            chat.setDirectDraft("/\(item.name)", thread: id)
            onSend("/\(item.name)")
            return
        }
        let next = "/\(item.name)" + (item.insertsSpace ? " " : "")
        chat.setDirectDraft(next, thread: id)
        secrets.edited(next)
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            if waitingToOpenTerminal {
                HStack(spacing: 10) {
                    ProgressView()
                        .controlSize(.small)
                    Text(snapshot.sessionView?.switchingHeadline ?? SessionViewWords.waitingToSwitchLabel)
                        .font(.subheadline)
                        .foregroundStyle(ToolrollTheme.ink)
                        .fixedSize(horizontal: false, vertical: true)
                    Spacer(minLength: 8)
                    Button("Cancel", action: onCancelWaitingTerminal)
                        .buttonStyle(ThemeButtonStyle(.secondary))
                        .accessibilityIdentifier("direct.terminal.cancelWait")
                }
                .padding(.horizontal, 12)
                .padding(.vertical, 8)
                .background(ToolrollTheme.surface, in: RoundedRectangle(cornerRadius: DesignTokens.radiusMd, style: .continuous))
            }
            if let prompt = snapshot.sessionView?.pendingPrompt {
                HStack(spacing: 10) {
                    Image(systemName: "questionmark.circle.fill")
                        .font(.body)
                        .foregroundStyle(DesignTokens.statusNeeds)
                        .accessibilityHidden(true)
                    Text(prompt.chatHeadline(agentName: snapshot.chat.agent))
                        .font(.subheadline.weight(.medium))
                        .foregroundStyle(ToolrollTheme.ink)
                        .fixedSize(horizontal: false, vertical: true)
                        .accessibilityIdentifier("direct.pendingPrompt")
                    Spacer(minLength: 8)
                    if snapshot.sessionView?.offersTerminal == true {
                        Button(SessionViewWords.answerInTerminalLabel, action: onOpenTerminal)
                            .buttonStyle(ThemeButtonStyle(.secondary))
                            .lineLimit(1)
                            .fixedSize(horizontal: true, vertical: false)
                            .accessibilityIdentifier("direct.pendingPrompt.answer")
                    }
                }
                .padding(.horizontal, 12)
                .padding(.vertical, 8)
                .background(DesignTokens.surfaceQuestion, in: RoundedRectangle(cornerRadius: DesignTokens.radiusMd, style: .continuous))
            }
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
            if let request = pending.first {
                TurboStepCard(request: request, count: pending.count, availableHeight: max(0, availableHeight - (snapshot.chat.readOnly ? 0 : shelfLimit / 2)),
                              enabled: canAct, saving: turboBusy, error: turboError, answer: onAnswer)
                    .id(request.digest + "-" + String(request.id))
                    .transition(.opacity)
            }
            if !snapshot.chat.readOnly {
                let question = secrets.question(for: draft)
                PhoneLiveShelf(app: app, decision: !pending.isEmpty).equatable()
                if !slashMatches.isEmpty {
                    SlashCommandMenu(
                        items: slashMatches,
                        onSelect: { pickSlash($0) },
                        onDismiss: { slashDismissed = draft }
                    )
                }
                ChatComposer(text: Binding(get: { draft }, set: {
                                 if $0 != slashDismissed { slashDismissed = nil }
                                 chat.setDirectDraft($0, thread: id)
                                 secrets.edited($0)
                             }),
                             canSend: canAct, placeholder: snapshot.running ? "Queue a message" : "Message \(snapshot.chat.agent)",
                             onStop: snapshot.running ? onStop : nil, stopping: snapshot.stopping,
                             canStop: canAct, question: question, questionBusy: writing, onSaveKey: onSaveKey,
                             onSendAnyway: { if let question { onSendAnyway(question) } }, focusRequest: focusRequest, focusChanged: focusChanged,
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

private enum DirectTerminalStartOutcome {
    case started(String)
    case waiting
}

private struct DirectTerminalStartSheet: View {
    let app: CompanionAppState
    let threadID: String
    let snapshot: DirectSnapshot
    let scope: String?
    let onDone: (DirectTerminalStartOutcome) -> Void

    @Environment(\.dismiss) private var dismiss
    @State private var review: PhoneTerminalReview? = nil
    @State private var loading = false
    @State private var busy = false
    @State private var errorText: String? = nil

    var body: some View {
        NavigationStack {
            VStack(alignment: .leading, spacing: 16) {
                Text("Open Claude Code in this chat's isolated copy. Returning to Chat leaves the terminal running.")
                    .font(.subheadline)
                    .foregroundStyle(ToolrollTheme.muted)
                    .fixedSize(horizontal: false, vertical: true)

                VStack(alignment: .leading, spacing: 10) {
                    row("Chat", snapshot.chat.title)
                    Divider().overlay(ToolrollTheme.hairline)
                    row("Project", review?.scope.name ?? snapshot.chat.project)
                    if let machine = review?.scope.machine, !machine.isEmpty {
                        Divider().overlay(ToolrollTheme.hairline)
                        row("Mac", machine)
                    }
                    Divider().overlay(ToolrollTheme.hairline)
                    row("Control lease", "5 minutes (locks after 60 s idle)")
                }
                .padding(14)
                .background(ToolrollTheme.surface, in: RoundedRectangle(cornerRadius: DesignTokens.radiusMd, style: .continuous))

                if loading {
                    HStack(spacing: 8) {
                        ProgressView().controlSize(.small)
                        Text("Preparing confirmation…").font(.footnote).foregroundStyle(ToolrollTheme.muted)
                    }
                }
                if let errorText {
                    Text(errorText)
                        .font(.footnote)
                        .foregroundStyle(ToolrollTheme.danger)
                        .fixedSize(horizontal: false, vertical: true)
                }

                Spacer(minLength: 0)

                Button {
                    Task { await confirm() }
                } label: {
                    HStack(spacing: 8) {
                        if busy { ProgressView().controlSize(.small) }
                        Text(busy ? "Opening…" : "Open terminal")
                    }
                    .frame(maxWidth: .infinity, minHeight: DesignTokens.targetTouch)
                }
                .buttonStyle(PillButtonStyle(filled: true))
                .disabled(loading || busy || (!app.isDemoMode && review == nil))
                .accessibilityIdentifier("direct.terminal.confirmStart")
            }
            .padding(20)
            .themedGroupedSurface()
            .phoneTitle("Open terminal")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Cancel") { dismiss() }
                        .disabled(busy)
                }
            }
            .task {
                guard !app.isDemoMode else { return }
                await loadChallenge()
            }
        }
        .presentationDetents([.medium])
    }

    private func row(_ label: String, _ value: String) -> some View {
        HStack(alignment: .firstTextBaseline, spacing: 12) {
            Text(label).font(.subheadline).foregroundStyle(ToolrollTheme.muted)
            Spacer(minLength: 8)
            Text(value).font(.subheadline.weight(.medium)).foregroundStyle(ToolrollTheme.ink).multilineTextAlignment(.trailing)
        }
    }

    private func loadChallenge() async {
        loading = true
        errorText = nil
        defer { loading = false }
        do {
            review = try await app.chatFetch(scope: scope) { [threadID] in
                try await $0.directTerminalChallenge(threadID)
            }
        } catch {
            errorText = (error as? CompanionRPCError)?.message ?? error.localizedDescription
        }
    }

    private func confirm() async {
        guard !busy else { return }
        busy = true
        errorText = nil
        defer { busy = false }
        do {
            if app.isDemoMode {
                let res = try await DemoDirectChatBook.shared.openTerminal(threadID)
                if res.waiting == true {
                    onDone(.waiting)
                } else if res.ok, let termID = res.terminalId {
                    onDone(.started(termID))
                } else {
                    errorText = res.error ?? "Couldn't open terminal."
                }
                return
            }
            guard let review else {
                await loadChallenge()
                return
            }
            let result = try await PhoneWriteGate.submit(review.approval, confirm: { try await app.signTerminal($0) }) { assertion in
                try await app.chatFetch(scope: scope) {
                    try await $0.directTerminalCommit(review: review, assertion: assertion, wait: false)
                }
            }
            if result.waiting == true {
                onDone(.waiting)
            } else if result.ok, let termID = result.terminalId {
                await app.phoneTerminals.refresh()
                onDone(.started(termID))
            } else {
                errorText = result.error ?? "Couldn't open terminal."
                await loadChallenge()
            }
        } catch is CancellationError {
        } catch {
            errorText = (error as? CompanionRPCError)?.message ?? error.localizedDescription
            if !app.isDemoMode { await loadChallenge() }
        }
    }
}

private struct DirectChanges: View {
    let app: CompanionAppState
    let chat: LeadChatModel
    let id: String
    let scope: String?
    let readOnly: Bool
    let reviewMessage: () -> Void
    @State private var pairing: CompanionSessionFence.Ticket?
    @State private var diff: DirectDiff?
    @State private var problem: String?
    @State private var retry = 0

    var body: some View {
        List {
            Group {
                if let diff {
                    Section {
                        ForEach(diff.files, id: \.file) { file in
                            NavigationLink {
                                DiffFileView(appState: app, direct: file, addToThread: readOnly ? nil : { quote, note in
                                    guard scope == app.chatScope, chat.admits(pairing) else { return false }
                                    let draft = chat.book.drafts["direct:" + id] ?? ""
                                    let text = draft + (draft.isEmpty ? "" : "\n\n") + quote + note
                                    chat.setDirectDraft(text, thread: id, quote: quote, diff: diff)
                                    return true
                                }, reviewMessage: reviewMessage)
                            } label: {
                                HStack(spacing: 8) {
                                    FileTypeIcon(path: file.path, size: 14)
                                    Text(file.path)
                                        .lineLimit(1)
                                        .truncationMode(.middle)
                                }
                            }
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
                pairing = pairingTicket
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

struct DirectMoveSheet: View {
    let app: CompanionAppState
    let move: DirectMove
    @State private var review: (String, DirectMove.Review)?
    @State private var packet: String?
    @State private var problem: String?
    @State private var busy = false
    @State private var request = 0
    @State private var receipt: DirectMove.Receipt?

    var body: some View {
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: 20) {
                    ChatMoveDestination(move.target.displayLabel, project: move.project, busy: busy)
                    if let (_, info) = review {
                        ChatMoveDetails(provider: info.provider, model: info.model, base: info.base,
                                        turns: info.turns, commits: info.commits, files: info.files)
                        if info.dirty {
                            Label("Includes uncommitted changes", systemImage: "pencil.line")
                                .font(.subheadline)
                        }
                        if receipt == nil {
                            Label {
                                Text(info.sealed || packet != nil
                                     ? "The original is read-only. Retry to open the same chat on the other Mac."
                                     : "The first passkey confirmation makes this chat read-only. The second starts the agent with the other Mac’s account. Credentials and approvals stay here.")
                            } icon: { Image(systemName: "lock") }
                            .font(.subheadline).foregroundStyle(DesignTokens.textSecondaryOpaque).fixedSize(horizontal: false, vertical: true)
                        }
                    }
                    if let problem {
                        Label(problem, systemImage: "exclamationmark.triangle")
                            .font(.body.weight(.medium)).fixedSize(horizontal: false, vertical: true)
                    }
                }.padding(.horizontal, 20).padding(.vertical, 16)
            }
            .background(DesignTokens.surfaceWindow)
            .safeAreaInset(edge: .bottom, spacing: 0) {
                Group {
                    if busy {
                        HStack {
                            ProgressView()
                            Text(review == nil ? "Checking both Macs…" : packet == nil ? "Saving chat…" : "Starting on the other Mac…")
                        }.frame(maxWidth: .infinity, minHeight: 52)
                    } else if let receipt {
                        Button { open(receipt) } label: {
                            Label("Open chat", systemImage: "text.bubble").frame(maxWidth: .infinity, minHeight: 28)
                        }
                    } else if review != nil {
                        let retry = packet != nil || review?.1.sealed == true
                        Button {
                            busy = true
                            Task { await transfer() }
                        } label: {
                            Label(retry ? "Retry move" : "Move and continue", systemImage: retry ? "arrow.clockwise" : "arrow.right")
                                .frame(maxWidth: .infinity, minHeight: 28)
                        }.disabled(app.chatScope != move.source && app.chatScope != move.target.scope)
                    } else if problem != nil {
                        Button { request += 1 } label: {
                            Label("Check again", systemImage: "arrow.clockwise").frame(maxWidth: .infinity, minHeight: 28)
                        }
                    }
                }
                .font(.headline).buttonStyle(.borderedProminent).controlSize(.large)
                .padding(.horizontal, 20).padding(.vertical, 12).background(.regularMaterial)
            }
            .navigationTitle("Move chat")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button(packet == nil ? "Cancel" : "Close") { app.directMove = nil }.disabled(busy && review != nil)
                }
            }
            .interactiveDismissDisabled(busy && review != nil)
            .task(id: request) {
                busy = true
                problem = nil
                defer { busy = false }
                do { review = try await app.reviewMove(move) }
                catch { problem = words(error) }
            }
        }
    }

    private func words(_ error: Error) -> String {
        if let failure = error as? DirectMove.Problem { return failure.localizedDescription }
        if let rpc = error as? CompanionRPCError, rpc.code == "refused" { return rpc.message }
        return packet == nil ? "Couldn’t confirm the move. Check both Macs are online and up to date, then try again."
            : "The original is read-only. Retry here or choose Retry move in the original chat."
    }

    private func transfer() async {
        defer { busy = false }
        guard let (destination, info) = review else { return }
        problem = nil
        do {
            if packet == nil { packet = try await app.sealMove(move, destination: destination, review: info) }
            guard let packet else { return }
            let result = try await app.finishMove(move, data: packet, digest: info.digest)
            if result.started { open(result) }
            else {
                receipt = result
                problem = "The chat arrived, but the agent couldn’t start. Open the chat to try again."
            }
        } catch {
            problem = words(error)
            if packet == nil { review = nil }
        }
    }

    private func open(_ result: DirectMove.Receipt) {
        guard app.chatScope == move.target.scope else { return }
        app.directMove = nil
        app.open(.direct(result.threadId))
    }
}
