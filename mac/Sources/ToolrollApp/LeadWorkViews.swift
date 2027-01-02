import SwiftUI
import ToolrollCore
import enum ToolrollShared.ChatReplyWords
import struct ToolrollShared.DemoProposal
import ToolrollSharedUI
import struct ToolrollShared.LeadTaskMention
import struct ToolrollShared.LeadPageRef
#if DEBUG
import enum ToolrollShared.CrewSample
#endif
import struct ToolrollShared.LeadPageBatch
import struct ToolrollShared.LeadPage

@MainActor
@Observable
final class LeadThreadMemory {
    @ObservationIgnored var onVisibilityChange: (() -> Void)?
    private var open: Set<String> = [] {
        didSet { if open != oldValue { onVisibilityChange?() } }
    }
    var seen: Set<Int> = [] {
        didSet { if seen != oldValue { onVisibilityChange?() } }
    }

    func newestTasks(_ messages: [LeadMessage]) -> Set<Int> {
        LeadTaskMention.newest(messages.filter {
            $0.earlierUpdate != true || seen.contains($0.id) || open.contains("earlier/\($0.id)")
        }.flatMap { $0.cards.compactMap(\.taskMention) })
    }

    func isOpen(_ key: String) -> Binding<Bool> {
        Binding(get: { self.open.contains(key) }, set: { if $0 { self.open.insert(key) } else { self.open.remove(key) } })
    }
}

private enum LeadWorkMetrics {
    static let row: CGFloat = 12
    static let detail: CGFloat = 11.5
    static let height: CGFloat = 28
    static let between: CGFloat = 14
}

@MainActor
@propertyWrapper
private struct LeadEase: DynamicProperty {
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    var wrappedValue: Animation? {
        reduceMotion || WorkspaceThemeEngine.shared.config.reducedMotion ? nil : .easeInOut(duration: DesignTokens.motionQuick)
    }
}

struct LeadFoldRow: View {
    let label: String
    var time: String?
    @Binding var isOpen: Bool
    @LeadEase private var ease

    var body: some View {
        Button {
            withAnimation(ease) { isOpen.toggle() }
        } label: {
            HStack(spacing: 8) {
                Text(label).lineLimit(1).truncationMode(.tail)
                if let time { Text(time).monospacedDigit().fixedSize() }
                Image(systemName: "chevron.right")
                    .font(.system(size: 9.5, weight: .semibold))
                    .foregroundStyle(ToolrollPalette.secondary(0.6))
                    .rotationEffect(.degrees(isOpen ? 90 : 0))
                    .accessibilityHidden(true)
            }
            .font(.system(size: LeadWorkMetrics.row))
            .foregroundStyle(ToolrollPalette.muted)
            .frame(maxWidth: .infinity, minHeight: LeadWorkMetrics.height, alignment: .leading)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityValue(isOpen ? "Expanded" : "Collapsed")
    }
}

struct LeadWorkParts: View {
    let parts: [LeadWorkPart]
    let answer: String
    let memory: LeadThreadMemory
    let proseSize: CGFloat
    var wide: Bool = false

    var body: some View {
        ForEach(parts, id: \.partId) { part in
            switch part {
            case .say(_, let text, _):
                LeadProse(text: text, size: proseSize)
            case .work(let id, let summary, let calls):
                LeadWorkGroup(summary: summary, calls: calls, isOpen: memory.isOpen("\(answer)/\(id)"))
            case .message(_, let message, let text):
                LeadOperatorBubble(text: text, wide: wide)
                    .accessibilityIdentifier("lead.joined.\(message)")
            case .other:
                EmptyView()
            }
        }
    }
}

private struct LeadWorkGroup: View {
    let summary: String
    let calls: [LeadWorkCall]
    @Binding var isOpen: Bool

    var body: some View {
        let worked = calls.filter { $0.state != "failed" }, failed = calls.filter { $0.state == "failed" }
        VStack(alignment: .leading, spacing: 4) {
            if !summary.isEmpty {
                if ChatReplyWords.workGroupIsExpandable(summary: summary, calls: calls) {
                    LeadFoldRow(label: summary, isOpen: $isOpen)
                    if isOpen { steps(worked) }
                } else {
                    Text(summary)
                        .lineLimit(1)
                        .truncationMode(.tail)
                        .font(.system(size: LeadWorkMetrics.row))
                        .foregroundStyle(ToolrollPalette.muted)
                        .frame(minHeight: LeadWorkMetrics.height)
                }
            }
            ForEach(failed, id: \.id) { call in
                HStack(alignment: .top, spacing: 8) {
                    StatusGlyph(tone: .failed, size: 14)
                    (Text("\(call.label).").foregroundStyle(ToolrollPalette.ink)
                        + Text(call.reason.map { " \($0)" } ?? "").foregroundStyle(ToolrollPalette.muted))
                        .font(.system(size: LeadWorkMetrics.row))
                        .lineLimit(nil)
                        .textSelection(.enabled)
                        .fixedSize(horizontal: false, vertical: true)
                }
                .accessibilityElement(children: .combine)
            }
        }
        .padding(.bottom, failed.isEmpty ? 0 : 6)
    }

    private func steps(_ worked: [LeadWorkCall]) -> some View {
        VStack(alignment: .leading, spacing: 6) {
            ForEach(worked, id: \.id) { call in
                Group {
                    if let found = call.found, !found.isEmpty {
                        ViewThatFits(in: .horizontal) {
                            HStack(alignment: .firstTextBaseline, spacing: 12) {
                                Text(call.label)
                                    .foregroundStyle(ToolrollPalette.ink)
                                    .fixedSize(horizontal: true, vertical: false)
                                Spacer(minLength: 0)
                                Text(found)
                                    .foregroundStyle(ToolrollPalette.muted)
                                    .fixedSize(horizontal: true, vertical: false)
                            }
                            VStack(alignment: .leading, spacing: 2) {
                                Text(call.label)
                                    .foregroundStyle(ToolrollPalette.ink)
                                    .lineLimit(nil)
                                    .fixedSize(horizontal: false, vertical: true)
                                    .frame(maxWidth: .infinity, alignment: .leading)
                                Text(found)
                                    .foregroundStyle(ToolrollPalette.muted)
                                    .lineLimit(nil)
                                    .fixedSize(horizontal: false, vertical: true)
                                    .frame(maxWidth: .infinity, alignment: .leading)
                            }
                        }
                    } else {
                        Text(call.label)
                            .foregroundStyle(ToolrollPalette.ink)
                            .lineLimit(nil)
                            .fixedSize(horizontal: false, vertical: true)
                            .frame(maxWidth: .infinity, alignment: .leading)
                    }
                }
                .textSelection(.enabled)
                .accessibilityElement(children: .combine)
            }
        }
        .font(.system(size: LeadWorkMetrics.detail))
        .padding(.bottom, 4)
        .transition(.opacity)
    }
}

struct LeadProse: View {
    let text: String
    let size: CGFloat
    var streaming = false

    var body: some View {
        NativeMarkdownView(markdown: text, compact: true, bodyFontSize: size, blockSpacing: 12, streaming: streaming)
            .frame(maxWidth: .infinity, alignment: .leading)
    }
}

struct LeadLiveRow: View {
    let label: String
    let since: Date?
    @State private var shown: (words: String, at: Date)
    @LeadEase private var ease

    init(label: String, since: Date?) {
        self.label = label
        self.since = since
        _shown = State(initialValue: (label, .now))
    }

    var body: some View {
        HStack(spacing: 12) {
            ToolrollKineticLoader(height: 16, color: ToolrollPalette.tint, still: ease == nil)
                .frame(width: 20)
            HStack(spacing: 8) {
                Text(shown.words)
                    .lineLimit(1)
                    .truncationMode(.tail)
                    .id(shown.words)
                    .transition(.opacity)
                if let since {
                    LiveShelfTime { now in
                        Text(LeadWorkTime.words(milliseconds: now.timeIntervalSince(since) * 1000))
                            .monospacedDigit()
                    }
                    .fixedSize()
                }
            }
        }
        .font(.system(size: LeadWorkMetrics.row))
        .foregroundStyle(ToolrollPalette.muted)
        .frame(maxWidth: .infinity, minHeight: LeadWorkMetrics.height, alignment: .leading)
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(shown.words)
        .accessibilityAddTraits(.updatesFrequently)
        .task(id: label) {
            guard label != shown.words else { return }
            let wait = 1 - Date.now.timeIntervalSince(shown.at)
            if wait > 0 { try? await Task.sleep(for: .seconds(wait)) }
            guard !Task.isCancelled else { return }
            withAnimation(ease) { shown = (label, .now) }
            AccessibilityNotification.Announcement(label).post()
        }
    }
}

private struct StreamingLeadAnswer: View {
    let stream: LeadStream
    let sentAt: Date?
    let answer: String
    let memory: LeadThreadMemory
    let wide: Bool
    let changed: () -> Void

    var body: some View {
        LeadLiveAnswer(turn: stream.turn, sentAt: sentAt, answer: answer, memory: memory, wide: wide)
            .onChange(of: stream.turn) { _, _ in changed() }
    }
}

struct LeadLiveAnswer: View {
    let turn: LiveLeadTurn?
    let sentAt: Date?
    let answer: String
    let memory: LeadThreadMemory
    var wide = false

    var body: some View {
        if let turn, turn.work == nil {
            VStack(alignment: .leading, spacing: 8) {
                LeadActivityLine(turn: turn)
                if wide, !turn.tools.isEmpty { FlowChipStrip(tools: turn.tools) }
                if !turn.text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                    if wide {
                        Text(turn.text)
                            .font(.system(size: 13.5))
                            .foregroundStyle(ToolrollPalette.ink)
                            .textSelection(.enabled)
                            .padding(10)
                            .frame(maxWidth: .infinity, alignment: .leading)
                            .background(ToolrollPalette.raised, in: RoundedRectangle(cornerRadius: DesignTokens.radiusCard, style: .continuous))
                    } else {
                        Text(turn.text).textSelection(.enabled)
                    }
                }
            }
            .padding(.horizontal, 2)
        } else {
            VStack(alignment: .leading, spacing: LeadWorkMetrics.between) {
                LeadWorkParts(parts: turn?.settledParts ?? [], answer: answer, memory: memory, proseSize: wide ? 13.5 : 13, wide: wide)
                if let words = turn?.answerWords, !words.isEmpty {
                    LeadProse(text: words, size: wide ? 13.5 : 13, streaming: turn?.done == false)
                }
                if let label = turn == nil ? "Thinking" : turn?.liveLabel {
                    LeadLiveRow(label: label, since: turn?.startedAt.map { Date(timeIntervalSince1970: $0 / 1000) } ?? sentAt)
                }
            }
            .padding(.horizontal, 2)
            .accessibilityElement(children: .contain)
        }
    }
}

struct LeadSavedAnswer<Extras: View>: View {
    let text: String
    let work: LeadWork
    let answer: String
    let memory: LeadThreadMemory
    let wide: Bool
    @ViewBuilder let extras: Extras

    var body: some View {
        let split = ChatReplyWords.splitStoppedNotice(text)
        VStack(alignment: .leading, spacing: LeadWorkMetrics.between) {
            LeadWorkParts(parts: work.parts, answer: answer, memory: memory, proseSize: wide ? 13.5 : 13, wide: wide)
            if !split.body.isEmpty { LeadProse(text: split.body, size: wide ? 13.5 : 13) }
            extras
            if let stopped = split.stoppedNotice {
                Text(stopped)
                    .font(.system(size: LeadWorkMetrics.row))
                    .foregroundStyle(ToolrollPalette.muted)
                    .fixedSize(horizontal: false, vertical: true)
            } else if !work.parts.isEmpty {
                Text("Worked for \(LeadWorkTime.words(milliseconds: Double(work.ms)))")
                    .monospacedDigit()
                    .font(.system(size: LeadWorkMetrics.row))
                    .foregroundStyle(ToolrollPalette.muted)
            }
        }
        .accessibilityElement(children: .contain)
    }
}

struct LeadWaitingMessage: View {
    let message: LeadQueuedMessage

    var body: some View {
        VStack(alignment: .leading, spacing: 2) {
            Text(message.text.isEmpty ? "Attachment" : message.text)
                .lineLimit(1)
                .foregroundStyle(ToolrollPalette.ink)
            if let detail = message.detail, !detail.isEmpty {
                Text(detail).foregroundStyle(ToolrollPalette.muted)
            }
        }
        .font(.callout)
        .frame(maxWidth: .infinity, alignment: .leading)
        .accessibilityElement(children: .combine)
    }
}

private struct CrewAbove: ViewModifier {
    let crew: CrewChatModel
    let wide: Bool
    let store: WorkbenchStore
    let pane: MacShelfPane

    func body(content: Content) -> some View {
        VStack(spacing: 0) {
            CrewHeader(crew, handlesEscape: store.ownsEscape(pane))
                .pageColumn(gutter: wide ? DesignTokens.space2xl : DesignTokens.spaceMd)
                .onChange(of: crew.fanned, initial: true) { _, open in
                    pane.crewOpen = open
                    if open { store.focusedShelf = pane }
                }
                .onDisappear { pane.crewOpen = false }
            content
        }
    }
}

struct LeadTranscript: View {
    let store: WorkbenchStore
    let crew: CrewChatModel
    let wide: Bool
    var shelf: MacShelfPane? = nil
    var bottomInset: CGFloat = 0
    @State private var memory = LeadThreadMemory()
    @State private var scroll = ScrollState()
    @State private var pages = CanvasPageSession()
    @State private var window = LeadPageWindow()
    @State private var workflow: LeadChatCard?
    @Namespace private var pageTransition
    @FocusState private var pageFocus: String?
    @FocusState private var composer: Bool
    @Environment(\.controlActiveState) private var active
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    private var refs: [LeadPageRef] { store.leadChat.messages.flatMap { $0.pageRefs ?? [] } }
    private var pageTicket: String {
        "\(store.pageSessionID)-\(store.sseConnected)-\(active)-\(window.revision)-\(window.requested(refs))"
    }
    @State private var showsJump = false
    @State private var hasNewReply = false
    @State private var sentHere = false
    @LeadEase private var ease

    private final class ScrollState {
        var follow = LeadScrollFollow()
        var last: ScrollFrame?

        func shouldAnchor(_ frame: ScrollFrame) -> Bool {
            let resized = last?.viewport != frame.viewport || last?.height != frame.height
            last = frame
            let catchUp = follow.observe(top: frame.top, height: frame.height, viewport: frame.viewport)
            return resized && catchUp
        }
    }

    private struct ScrollFrame: Equatable {
        let top: CGFloat
        let height: CGFloat
        let viewport: CGFloat
    }

    private var layout: LeadTranscriptLayout { store.chats.layout() }

    private func anchors(_ layout: LeadTranscriptLayout) -> [(Int, String)] { layout.beforeLive.map { ($0.id, $0.at ?? "") } }

    private func openCrew() async {
        #if DEBUG
        if store.activeProfile.isDemo, let state = store.crewSample ?? CrewDemo.selected {
            let messages = store.leadChat.messages
            let on = messages.flatMap(\.cards).contains { $0.id == CrewSample.card && $0.state == "confirmed" }
            await crew.demo(state, messages: CrewSample.inChat(state) ? messages.map { ($0.id, $0.at ?? "") } : [], cardOn: on)
            return
        }
        #endif
        let chat = store.leadChat
        let project = store.resolvedProjectPath(for: store.selectedProject)
        let client = store.client
        await crew.open(leadId: chat.past == nil ? chat.leadId : nil, seed: chat.past == nil ? chat.crew : nil,
                        allowed: store.isLocalSession && chat.canSend, stale: client == nil, feedOnly: !store.isLocalSession,
                        messages: anchors(layout), scope: store.pageSessionID.uuidString) { [weak store] call in
            guard let client, store?.client === client else { throw ToolrollClientError.unauthenticated }
            return try await client.crewChat(call, project: project)
        }
    }

    private static let end = "lead-end"
    private var top: CGFloat { wide ? 20 : 12 }
    private var bottom: CGFloat { wide ? 18 : 12 }
    private var spacing: CGFloat { wide ? 16 : 14 }

    var body: some View {
        let layout = self.layout
        let messages = crew.hidesChat ? [] : layout.beforeLive
        let sending = layout.visibleSending
        let current = !sentHere || sending != nil ? messages.endIndex : messages.lastIndex(where: \.isOperator) ?? messages.endIndex
        let keys = layout.savedKeys
        let hasLive = current < messages.endIndex || sending != nil || store.leadIsWorking || !layout.afterLive.isEmpty
        let lastCard = !hasLive && messages.last?.cards.isEmpty == false ? messages.last?.id : nil
        let replySignal = messages.last?.id
        ScrollViewReader { proxy in
            ScrollView {
                VStack(alignment: .leading, spacing: spacing) {
                    CrewPageStart(crew)
                    CrewRows(crew)
                    if current > messages.startIndex {
                        LazyVStack(alignment: .leading, spacing: spacing) {
                            ForEach(messages[..<current]) { message in
                                row(message, keys: keys, deliveries: layout.deliveryByMessageId)
                                crewPosts(after: message.id, startsPage: message.id == lastCard)
                            }
                        }
                    }
                    if hasLive {
                        ZStack(alignment: .topLeading) {
                            if sentHere {
                                Color.clear.containerRelativeFrame(.vertical) { height, _ in
                                    max(0, height - top - spacing - bottom)
                                }
                            }
                            VStack(alignment: .leading, spacing: spacing) {
                                ForEach(messages[current...]) { message in
                                    row(message, keys: keys, deliveries: layout.deliveryByMessageId)
                                    CrewRows(crew, after: message.id)
                                }
                                if let sending { row(sending, keys: keys, deliveries: layout.deliveryByMessageId) }
                                if store.leadIsWorking {
                                    StreamingLeadAnswer(stream: store.chats.live, sentAt: store.leadTurnStartedAt,
                                                        answer: crew.hidesChat ? LeadAnswerKey.live(after: sending.map { [$0] } ?? []) : layout.liveKey,
                                                        memory: memory, wide: wide) {
                                        scroll.follow.noteReplyUpdate()
                                        syncJumpState()
                                    }
                                }
                                ForEach(layout.afterLive) { waiting in
                                    LeadOperatorBubble(
                                        text: waiting.message.text,
                                        wide: wide,
                                        delivery: waiting.delivery,
                                        onRemove: waiting.isPending || store.activeProfile.isDemo ? nil : { Task { [sender = store.sender] in await store.removeQueuedLeadMessage(waiting.message.id, from: sender) } }
                                    )
                                    .accessibilityIdentifier("lead.waiting.\(waiting.id)")
                                }
                            }
                            .frame(maxWidth: .infinity, alignment: .topLeading)
                        }
                    }
                    CrewPageEnd(crew)
                    Color.clear.frame(height: bottom + bottomInset).id(Self.end)
                }
                .environment(\.newestLeadTasks, memory.newestTasks(messages))
                .environment(crew)
                .padding(.top, top)
                .pageColumn(gutter: wide ? DesignTokens.space2xl : DesignTokens.spaceMd)
                .onGeometryChange(for: ScrollFrame?.self) { geometry in
                    guard let bounds = geometry.bounds(of: .scrollView) else { return nil }
                    return ScrollFrame(top: bounds.minY.rounded(), height: geometry.size.height.rounded(), viewport: bounds.height.rounded())
                } action: { frame in
                    guard let frame, frame.viewport > 0 else { return }
                    let opening = scroll.last == nil
                    if scroll.shouldAnchor(frame) {
                        withTransaction(Transaction(animation: nil)) { proxy.scrollTo(Self.end, anchor: .bottom) }
                        if opening {
                            Task { @MainActor in
                                if scroll.follow.following { proxy.scrollTo(Self.end, anchor: .bottom) }
                            }
                        }
                    }
                    syncJumpState()
                }
            }
            .overlay(alignment: .bottom) {
                if showsJump {
                    Button { toEnd(proxy) } label: {
                        HStack(spacing: 6) {
                            Image(systemName: "chevron.down")
                                .font(.system(size: 11, weight: .semibold))
                                .foregroundStyle(ToolrollPalette.ink)
                            Text(hasNewReply ? (crew.active ? "New messages" : "New reply") : "Scroll to end")
                                .font(.system(size: 12, weight: .medium))
                                .foregroundStyle(ToolrollPalette.ink)
                                .lineLimit(1)
                                .fixedSize(horizontal: true, vertical: false)
                        }
                        .padding(.horizontal, 12)
                        .frame(minHeight: 30)
                        .contentShape(Capsule())
                    }
                    .buttonStyle(.plain)
                    .toolrollGlassCapsule(interactive: true)
                    .fixedSize()
                    .help(hasNewReply ? (crew.active ? "New messages" : "New reply") : "Scroll to end")
                    .accessibilityLabel(hasNewReply ? (crew.active ? "New messages" : "New reply") : "Scroll to end")
                    .padding(.top, 4)
                    .padding(.bottom, 10 + bottomInset)
                    .frame(maxWidth: .infinity)
                    .transition(.opacity)
                }
            }
            .onAppear { proxy.scrollTo(Self.end, anchor: .bottom) }
            .onChange(of: sending?.id, initial: true) { _, id in
                guard id != nil else { return }
                guard scroll.follow.noteUserSend() else { return }
                sentHere = true
                toEnd(proxy)
            }
            .onChange(of: store.chats.pendingWaitingLeadMessages.last?.id) { _, id in
                guard id != nil else { return }
                guard scroll.follow.noteUserSend() else { return }
                toEnd(proxy)
            }
            .onChange(of: crew.latest) { old, latest in
                if latest > old { scroll.follow.noteReplyUpdate(); syncJumpState() }
            }
            .onChange(of: replySignal) { _, _ in
                scroll.follow.noteReplyUpdate()
                syncJumpState()
            }
            .onChange(of: store.leadChat.session) { before, _ in
                guard before != nil else { return }
                workflow = nil
                memory = LeadThreadMemory()
                sentHere = false
                scroll.follow.resume()
                syncJumpState()
            }
        }
        .modifier(CrewAbove(crew: crew, wide: wide, store: store, pane: shelf ?? store.primaryShelf))
        .leadAnswers(key: store.pageSessionID.uuidString, allowed: store.canChangeLeadAnswers && store.leadChat.past == nil, store.answerActs { [weak store] in await store?.refreshLeadChat() })
        .environment(\.providerMark) { id, size in AnyView(ProviderBrandGlyph(provider: id, size: size)) }
        .task(id: store.pageSessionID) { await openCrew() }
        .onChange(of: store.leadChat) { _, _ in Task { await openCrew() } }
        .onChange(of: layout.beforeLive.map(\.id)) { _, _ in
            if !crew.isDemo { Task { await crew.follow(anchors(self.layout)) } }
        }
        .onChange(of: crew.settingsRevision) { _, _ in
            if !crew.isDemo { Task { await store.refreshLeadChat() } }
        }
        .onChange(of: store.crewRefresh) { _, _ in
            if crew.active { Task { await crew.reload() } }
        }
        .modifier(CanvasPageSplit(store: store, pages: pages, scope: .project(""), running: store.leadIsWorking,
                                  namespace: pageTransition, composer: $composer, hasComposer: false, reply: true,
                                  workflow: workflow, closeWorkflow: {
            if let workflow { pageFocus = "workflow-\(workflow.id)" }
            workflow = nil
            if !store.activeProfile.isDemo { Task { await store.refreshLeadChat() } }
        }))
        .onChange(of: store.pageSessionID) { workflow = nil; pages.close(); window = LeadPageWindow() }
        .onChange(of: pages.open) { _, open in
            if !open { pageFocus = pages.opener; window.revision += 1 }
        }
        .modifier(VisibleThread(store: store, opening: pages.open || workflow != nil || store.leadIsWorking ? nil : store.leadChat.opening))
        .task(id: pageTicket) {
            guard !refs.isEmpty else { pages.close(); window = LeadPageWindow(); return }
            let demo = store.activeProfile.isDemo
            guard demo || store.client != nil else { return }
            await LeadPageWindow.load(window.requested(refs), into: $window) { ids in
                if demo { return LeadPageBatch(cards: LeadPage.examples.filter { ids.contains($0.id) }) }
                guard let client = store.client else { throw CancellationError() }
                do { return try await client.replyPages(ids) }
                catch ToolrollClientError.unreachable { throw URLError(.notConnectedToInternet) }
            }
            guard !Task.isCancelled else { return }
            pages.setReplyAccess(window.canEdit)
            if pages.open, !window.cards.contains(where: { "reply-\($0.id)" == pages.opener && $0.slug != nil }) { pages.close() }
        }
    }

    private func syncJumpState() {
        let nextShow = scroll.follow.showsJumpButton
        let nextNew = scroll.follow.newReply
        if showsJump != nextShow || hasNewReply != nextNew {
            withAnimation(ease) {
                showsJump = nextShow
                hasNewReply = nextNew
            }
        }
    }

    private func toEnd(_ proxy: ScrollViewProxy) {
        scroll.follow.resume()
        proxy.scrollTo(Self.end, anchor: .bottom)
        syncJumpState()
    }

    @ViewBuilder private func crewPosts(after id: Int, startsPage: Bool) -> some View {
        if startsPage && crew.hasRows(after: id) {
            ZStack(alignment: .topLeading) {
                Color.clear.containerRelativeFrame(.vertical) { height, _ in
                    max(0, height - bottom - spacing - DesignTokens.spaceSm)
                }
                CrewRows(crew, after: id)
            }
        } else {
            CrewRows(crew, after: id)
        }
    }

    @ViewBuilder private func row(_ message: LeadMessage, keys: [Int: String], deliveries: [Int: LeadDeliveryStatus]) -> some View {
        if message.id == store.newestOperatorLeadMessageId, let sent = message.createdDate {
            LiveShelfTime(until: sent.addingTimeInterval(LeadMessage.takeBackWindowSeconds)) { now in
                messageRow(message, keys: keys, delivery: deliveries[message.id], takeBack: message.takeBackRemainingSeconds(now: now))
            }
        } else {
            messageRow(message, keys: keys, delivery: deliveries[message.id], takeBack: 0)
        }
        if let refs = message.pageRefs {
            LeadPageRows(refs, window: $window, inactive: !store.sseConnected || pages.open, undo: { [sender = store.sender] page in
                try await store.undoReplyPage(page, from: sender)
            }) { page in
                let id = "reply-\(page.id)"
                LeadPageLabel(
                    page,
                    onOpen: {
                        workflow = nil
                        pages.showReply(page, client: store.activeProfile.isDemo ? nil : store.client,
                                        demo: store.activeProfile.isDemo, editable: window.canEdit)
                    },
                    onSelectOption: { option in
                        workflow = nil
                        pages.showReply(page, client: store.activeProfile.isDemo ? nil : store.client,
                                        demo: store.activeProfile.isDemo, editable: window.canEdit)
                        if let slug = page.slug {
                            pages.select(option.key, for: slug)
                        }
                    }
                )
                .focused($pageFocus, equals: id)
                .disabled(pages.writing || pages.applying)
                .background {
                    if !reduceMotion && !WorkspaceThemeEngine.shared.config.reducedMotion && !(pages.open && pages.opener == id) {
                        Color.clear.matchedGeometryEffect(id: id, in: pageTransition, properties: .position)
                    }
                }
            }
        }
    }

    private func messageRow(_ message: LeadMessage, keys: [Int: String], delivery: LeadDeliveryStatus?, takeBack: Int) -> LeadMessageRow {
        LeadMessageRow(
            message: message,
            memory: memory,
            answer: keys[message.id] ?? "",
            leadName: store.leadChat.leadName,
            wide: wide,
            delivery: delivery,
            canTakeBack: takeBack > 0,
            takeBackSecondsLeft: takeBack,
            isTakingBack: store.isTakingBackLeadMessage,
            onTakeBack: { Task { [sender = store.sender] in _ = await store.takeBackLeadMessage(messageId: message.id, from: sender) } },
            onSelectAskOption: { option in
                let sender = store.sender
                Task { await store.sendLeadMessage(option, from: sender) }
            },
            workflowLabel: { card in
                if card.workflowDraft != nil {
                    return AnyView(MacWorkflowProposal(store: store, card: card).disabled(pages.writing || pages.applying))
                }
                let id = "workflow-\(card.id)"
                return AnyView(Button {
                    pages.close()
                    workflow = card
                } label: { LeadPageLabel(.workflow(card.id, title: card.label)) }
                .buttonStyle(.plain)
                .focused($pageFocus, equals: id)
                .disabled(pages.writing || pages.applying)
                .background {
                    if !reduceMotion && !WorkspaceThemeEngine.shared.config.reducedMotion && workflow?.id != card.id {
                        Color.clear.matchedGeometryEffect(id: id, in: pageTransition, properties: .position)
                    }
                })
            },
            onConfirmProposal: { card in Task { [sender = store.sender] in await store.confirmLeadProposal(card, from: sender) } },
            onDismissProposal: { card in Task { [sender = store.sender] in await store.dismissLeadProposal(card, from: sender) } },
            onOpenLink: { link in Task { await store.openLeadLink(link) } },
            onOpenTask: { item, active in store.act { await store.openLeadTask(item, active: active) } },
            askedAt: wide ? nil : askedAt(message)
        )
    }

    private func askedAt(_ message: LeadMessage) -> String? {
        guard message.work == nil, !message.isOperator else { return nil }
        return store.leadChat.messages.last { $0.isOperator && $0.id < message.id }?.at
    }
}

struct MacWorkflowProposal: View {
    let store: WorkbenchStore
    let card: LeadChatCard
    var didChange: () -> Void = {}
    @State private var demo = DemoProposal()

    var body: some View {
        if card.workflowDraft != nil, store.activeProfile.isDemo {
            WorkflowProposalCard(proposal: card.id, title: card.label, draft: demo.summary, offline: false,
                                 preview: { demo.preview($0) }, confirm: { input, _ in demo.confirm(input) },
                                 openWorkflowSteps: { _ in }, refresh: {})
        } else if let draft = card.workflowDraft {
            let account = store.accountMark
            let client = store.client
            WorkflowProposalCard(proposal: card.id, title: card.label, draft: draft, offline: client == nil,
                preview: { input in
                    guard store.accountMark == account, let client, store.client === client,
                          store.isLocalSession, await client.canConfirmWorkflow else {
                        throw ToolrollClientError.refused("Sign in locally to review this workflow.")
                    }
                    return try await client.workflowReview(input)
                },
                confirm: { input, review in
                    guard store.accountMark == account, let client, store.client === client,
                          store.isLocalSession, await client.canConfirmWorkflow else {
                        throw ToolrollClientError.refused("Sign in again to approve this workflow.")
                    }
                    return try await client.workflowConfirm(input, review: review)
                }, openWorkflowSteps: openWorkflowSteps, refresh: {
                    guard store.accountMark == account else { return }
                    didChange()
                    Task { await store.refreshAll() }
                })
            .id(card.id).id(account)
        }
    }

    private func openWorkflowSteps(_ href: String) {
        if href.hasPrefix("/t/"), let task = href.dropFirst(3).split(separator: "?").first {
            Task { await store.selectTask(String(task)) }
        } else { store.openInBrowser(path: href) }
    }
}
