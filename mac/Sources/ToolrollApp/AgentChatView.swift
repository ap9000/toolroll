import AppKit
import Observation
import SwiftUI
import ToolrollCore
import ToolrollShared
import ToolrollSharedUI

private struct DirectChatGallerySelection: Identifiable, Equatable {
    let id = UUID()
    let artifacts: [DirectChatArtifact]
    let initialIndex: Int
}

private struct DirectChatModeSegmentedControl: NSViewRepresentable {
    let selection: ChatThreadViewMode
    let offersTerminal: Bool
    let unavailableReason: String?
    let onSelect: (ChatThreadViewMode) -> Void

    final class Coordinator: NSObject {
        var onSelect: (ChatThreadViewMode) -> Void
        init(onSelect: @escaping (ChatThreadViewMode) -> Void) { self.onSelect = onSelect }
        @MainActor @objc func changed(_ sender: NSSegmentedControl) {
            let modes = ChatThreadViewMode.allCases
            let idx = sender.selectedSegment
            guard idx >= 0, idx < modes.count else { return }
            onSelect(modes[idx])
        }
    }

    func makeCoordinator() -> Coordinator { Coordinator(onSelect: onSelect) }

    func makeNSView(context: Context) -> NSSegmentedControl {
        let labels = ChatThreadViewMode.allCases.map(\.rawValue)
        let control = NSSegmentedControl(labels: labels, trackingMode: .selectOne, target: context.coordinator, action: #selector(Coordinator.changed(_:)))
        control.segmentStyle = .automatic
        control.controlSize = .small
        control.setAccessibilityLabel("Thread view")
        control.setAccessibilityIdentifier("directChat.viewMode")
        apply(to: control)
        return control
    }

    func updateNSView(_ control: NSSegmentedControl, context: Context) {
        context.coordinator.onSelect = onSelect
        apply(to: control)
    }

    private func apply(to control: NSSegmentedControl) {
        let modes = ChatThreadViewMode.allCases
        let idx = modes.firstIndex(of: selection) ?? 0
        if control.selectedSegment != idx { control.selectedSegment = idx }
        control.setEnabled(true, forSegment: 0)
        control.setEnabled(offersTerminal, forSegment: 1)
        control.setEnabled(offersTerminal, forSegment: 2)
        control.setToolTip("Chat", forSegment: 0)
        let disabledTip = unavailableReason ?? SessionViewWords.defaultUnavailableReason
        control.setToolTip(offersTerminal ? "Terminal (⌘T)" : disabledTip, forSegment: 1)
        control.setToolTip(offersTerminal ? "Split (⌥⌘T)" : disabledTip, forSegment: 2)
    }
}

public struct AgentChatView: View {
    @Bindable var store: WorkbenchStore
    let thread: AgentChatThread

    @State private var showMovedChat = false
    @State private var showHeldFiles = false
    @State private var isComposerDropTargeted: Bool = false
    @State private var expandedToolMessageIds: Set<String> = []
    @State private var selectedDiffFileFilter: String? = nil
    @State private var quoteOld = false
    @State private var diffSelectionFile: String? = nil
    @State private var diffSelectionStart: Int? = nil
    @State private var diffSelectionEnd: Int? = nil
    @State private var selectionPatch: String?
    @State private var isDiffBatchExpanded: Bool = false
    @AppStorage("toolroll.mac.diffDisplayMode") private var diffDisplayModeRaw: String = DiffDisplayMode.unified.rawValue
    @State private var cachedDiffRawText: String = ""
    @State private var cachedParsedDiffFiles: [ParsedUnifiedDiffFile] = []
    @State private var cachedDiffRowsByPath: [String: [DiffRow]] = [:]
    @State private var cachedSideBySideByPath: [String: [DiffSideBySideRow]] = [:]
    @State private var unfoldedChatDiffByPath: [String: Set<String>] = [:]
    @State private var isDiffFindOpen: Bool = false
    @State private var diffFindQuery: String = ""
    @State private var diffActiveMatchIndex: Int = 0
    @FocusState private var diffFindFocused: Bool
    @State private var diffActiveHunkIndex: Int = -1
    @State private var diffScrollTargetID: String? = nil
    @State private var diffScrollTick: Int = 0
    @State private var chatSize: CGSize = .zero
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var isPosturePopoverOpen: Bool = false
    @State private var isUsagePopoverOpen: Bool = false
    @State private var isHarnessSwitcherOpen: Bool = false
    @State private var switcherTab: AgentChatProvider = .claude
    @State private var switcherSearch: String = ""
    @State private var lightboxSelection: DirectChatGallerySelection? = nil
    @State private var localAttachmentPreview: ([ParsedMessageAttachment], Int)? = nil
    @State private var isLocalLightboxOpen = false
    @FocusState private var replyFocused: Bool
    @State private var pages = CanvasPageSession()
    @State private var slashIndex: Int = 0
    @State private var slashDismissedText: String? = nil
    @Namespace private var pageTransition
    @State private var chatScroll = ChatScrollObserver()
    @State private var showJump = false
    @State private var hasUnseenReply = false
    @State private var composerOverlayHeight: CGFloat = 92

    var paneFocused: Bool? = nil
    @State private var splitShelf: MacShelfPane
    private var shelfPane: MacShelfPane { paneFocused == nil || store.selectedChatThreadId == thread.id ? store.primaryShelf : splitShelf }

    public init(store: WorkbenchStore, thread: AgentChatThread, paneFocused: Bool? = nil) {
        _splitShelf = State(initialValue: store.makeShelfPane())
        self.paneFocused = paneFocused
        self.store = store
        self.thread = thread
    }

    private var replyTextBinding: Binding<String> {
        Binding(
            get: { store.chatReplyDrafts[thread.id]?.text ?? "" },
            set: {
                store.chatReplyDrafts[thread.id, default: ComposerDraft()].text = $0
                store.secrets(in: thread.id).edited($0)
            }
        )
    }

    private var currentAttachments: [ComposerAttachment] {
        store.chatReplyDrafts[thread.id]?.attachments ?? []
    }

    private func addChatAttachments(_ incoming: [ComposerAttachment], to chats: AccountChats) {
        appendUniqueAttachments(incoming, to: &chats.drafts[thread.id, default: ComposerDraft()].attachments)
    }

    private func removeChatAttachment(_ id: UUID) {
        var list = store.chatReplyDrafts[thread.id]?.attachments ?? []
        list.removeAll { $0.id == id }
        store.chatReplyDrafts[thread.id, default: ComposerDraft()].attachments = list
    }

    private var isRunning: Bool {
        store.runningChatThreadIds.contains(thread.id) || thread.running
    }

    private var gitDiff: AgentChatGitDiff {
        store.chatThreadDiffs[thread.id] ?? AgentChatGitDiff()
    }

    private var activeScopedDiff: AgentChatGitDiff {
        store.activeChatDiff(for: thread.id)
    }

    private var diffDisplayMode: DiffDisplayMode {
        get { DiffDisplayMode(rawValue: diffDisplayModeRaw) ?? .unified }
        nonmutating set { diffDisplayModeRaw = newValue.rawValue }
    }

    private var activeDiffRawText: String {
        selectionPatch ?? activeScopedDiff.diffText
    }

    private var visibleParsedDiffFiles: [ParsedUnifiedDiffFile] {
        guard let targetFile = selectedDiffFileFilter else { return cachedParsedDiffFiles }
        return cachedParsedDiffFiles.filter { $0.path == targetFile }
    }

    private func rebuildChatDiffCache() {
        let raw = activeDiffRawText
        guard raw != cachedDiffRawText else { return }
        cachedDiffRawText = raw
        cachedParsedDiffFiles = DiffReviewEngine.parseUnifiedDiff(raw)
        cachedDiffRowsByPath = [:]
        cachedSideBySideByPath = [:]
        unfoldedChatDiffByPath = [:]
        diffActiveHunkIndex = -1
        diffActiveMatchIndex = 0
        for file in cachedParsedDiffFiles { rebuildChatDiffRows(file) }
    }

    private func rebuildChatDiffRows(_ file: ParsedUnifiedDiffFile) {
        let path = file.path
        let body = ResultDiffFileBody(file: 0, path: file.path, meta: ["+++ /dev/null"], hunks: file.hunks)
        let rows = DiffReviewLayout.rows(
            body: body,
            complete: false,
            unfolded: unfoldedChatDiffByPath[path] ?? []
        )
        cachedDiffRowsByPath[path] = rows
        cachedSideBySideByPath[path] = DiffReviewLayout.sideBySideRows(from: rows)
    }

    private var queuedReviewComments: [InlineDiffComment] {
        store.chats.pendingChatReviewComments[thread.id] ?? []
    }

    private func chatSelectionRange(for filePath: String) -> ClosedRange<Int>? {
        guard diffSelectionFile == filePath, let start = diffSelectionStart else { return nil }
        let end = diffSelectionEnd ?? start
        return min(start, end)...max(start, end)
    }

    private func handleChatDiffLineClick(filePath: String, line: DiffRowLine, targetOld: Bool, shiftHeld: Bool) {
        if shiftHeld, diffSelectionFile == filePath, let anchor = diffSelectionStart,
           let sameSide = line.targetLine(forOldSide: quoteOld) {
            diffSelectionEnd = (sameSide == anchor) ? nil : sameSide
            return
        }
        guard let targetNumber = line.targetLine(forOldSide: targetOld) else { return }
        if targetOld != quoteOld {
            clearChatDiffSelection()
            quoteOld = targetOld
        }
        if diffSelectionFile == filePath && diffSelectionStart == targetNumber && diffSelectionEnd == nil && quoteOld == targetOld {
            clearChatDiffSelection()
        } else {
            selectionPatch = selectionPatch ?? activeScopedDiff.diffText
            diffSelectionFile = filePath
            diffSelectionStart = targetNumber
            diffSelectionEnd = nil
        }
    }

    private func clearChatDiffSelection() {
        selectionPatch = nil
        diffSelectionFile = nil
        diffSelectionStart = nil
        diffSelectionEnd = nil
    }

    public var body: some View {
        VStack(spacing: 0) {
            workspaceStatusStrip

            if let notice = store.notice {
                WorkbenchNoticeBanner(store: store, notice: notice)
                HairlineDivider()
            }

            if store.showBackgroundServiceBanner && !store.directChatBackgroundOn && store.canManageBackgroundService {
                backgroundServiceBanner
                HairlineDivider()
            }

            if let gitError = store.chatGitBindingErrors[thread.id] {
                gitRepairBanner(gitError)
                HairlineDivider()
            }

            if !thread.mainDirtyFiles.isEmpty {
                mainDirtyBanner
                HairlineDivider()
            }

            if let latestShip = thread.ships.first {
                shipStatusBanner(latestShip)
                HairlineDivider()
            }

            let mode = store.chatMode(for: thread.id)
            if store.isChatDiffDrawerOpen && mode != .terminal && (!gitDiff.isEmpty || !activeScopedDiff.isEmpty || !queuedReviewComments.isEmpty || selectionPatch != nil) {
                diffPreviewDrawer
                    .onChange(of: activeDiffRawText, initial: true) { _, _ in rebuildChatDiffCache() }
                HairlineDivider()
            }

            let sessionView = store.sessionView(for: thread.id)
            if mode == .split {
                HSplitView {
                    structuredChatPane
                        .frame(minWidth: 320, maxWidth: .infinity, maxHeight: .infinity)

                    LiveTerminalPaneView(
                        store: store,
                        session: store.terminalSession(forChatThreadId: thread.id),
                        summary: store.terminalSummary(forChatThreadId: thread.id),
                        inMainPane: true,
                        projectOverride: thread.projectName,
                        threadKey: TerminalSessionStore.chatThreadKey(thread.id),
                        onCloseSplit: {
                            withAnimation(reduceMotion ? nil : WorkspaceThemeEngine.shared.snappyAnimation) {
                                store.setChatThreadViewMode(.chat, for: thread.id)
                            }
                        },
                        isFocused: paneFocused != false
                    )
                    .frame(minWidth: 300, maxWidth: .infinity, maxHeight: .infinity)
                }
            } else {
                ZStack {
                    structuredChatPane
                        .opacity(mode == .chat ? 1 : 0)
                        .allowsHitTesting(mode == .chat)
                        .disabled(mode != .chat)
                        .accessibilityHidden(mode != .chat)

                    if mode == .terminal || sessionView?.open == true || store.terminalSession(forChatThreadId: thread.id) != nil {
                        LiveTerminalPaneView(
                            store: store,
                            session: store.terminalSession(forChatThreadId: thread.id),
                            summary: store.terminalSummary(forChatThreadId: thread.id),
                            inMainPane: true,
                            projectOverride: thread.projectName,
                            threadKey: TerminalSessionStore.chatThreadKey(thread.id),
                            isFocused: mode == .terminal && paneFocused != false
                        )
                        .frame(maxWidth: .infinity, maxHeight: .infinity)
                        .opacity(mode == .terminal ? 1 : 0)
                        .allowsHitTesting(mode == .terminal)
                        .accessibilityHidden(mode != .terminal)
                    }
                }
            }
        }
        .background(ToolrollPalette.codeBg)
        .modifier(CanvasPageSplit(store: store, pages: pages, scope: .thread(thread.id), running: isRunning,
                                  namespace: pageTransition, composer: $replyFocused,
                                  minWidth: store.chatMode(for: thread.id) == .split ? 621 : 380))
        .modifier(VisibleThread(store: store, opening: store.chatMode(for: thread.id) == .terminal || pages.open ? nil : thread.opening,
                                chat: store.chatMode(for: thread.id) == .terminal || pages.open ? nil : thread.id))
        .onDisappear { store.leftChat(thread.id) }
        .onAppear {
            if store.chatMode(for: thread.id) == .chat && paneFocused != false && thread.messages.last?.secretCard == nil {
                replyFocused = true
            }
            if store.selectedChatThreadId != thread.id, !thread.id.hasPrefix("pending-") {
                store.act { _ = await store.refreshDirectChatDetail(threadId: thread.id) }
            }
        }
        .onChange(of: store.chatMode(for: thread.id)) { _, newMode in
            if newMode == .terminal { replyFocused = false }
            if newMode == .chat && paneFocused != false && thread.messages.last?.secretCard == nil {
                replyFocused = true
            }
        }
        .sheet(item: $lightboxSelection) { selection in
            DirectChatArtifactLightbox(
                store: store,
                artifacts: selection.artifacts,
                initialIndex: selection.initialIndex
            )
            .id(store.pageSessionID)
            .dismissSheetOnOutsideClick()
        }
        .sheet(isPresented: $isLocalLightboxOpen) {
            if let preview = localAttachmentPreview {
                LocalAttachmentLightbox(images: preview.0, initialIndex: preview.1)
                    .dismissSheetOnOutsideClick()
            }
        }
    }

    private var structuredChatPane: some View {
        ZStack(alignment: .bottom) {
            ScrollViewReader { proxy in
                ShelfThreadScroll(proxy) {
                    LazyVStack(alignment: .leading, spacing: 14) {
                        if !thread.attachments.isEmpty {
                            threadAttachmentsStrip
                        }
                        ForEach(thread.messages.filter { $0.role != .user || !$0.text.isEmpty || $0.switchedFromProvider != nil }) { msg in
                            messageRow(msg)
                                .id(msg.id)
                        }
                        CanvasPageCards(store: store, pages: pages, namespace: pageTransition)
                        Color.clear.frame(height: max(21, composerOverlayHeight + 20)).id("chat-bottom-anchor")
                    }
                    .padding(.top, 18)
                    .pageColumn()
                    .background(ChatScrollProbe(observer: chatScroll))
                    .onGeometryChange(for: DirectChatViewport?.self) { geometry in
                        guard let bounds = geometry.bounds(of: .scrollView), bounds.height > 0 else { return nil }
                        return DirectChatViewport(top: bounds.minY, height: geometry.size.height, viewport: bounds.height)
                    } action: { frame in
                        guard let frame else { return }
                        let follow = frame.followsGrowth(from: chatScroll.last, scrolling: chatScroll.scrolling)
                        chatScroll.last = frame
                        if follow {
                            var transaction = Transaction(animation: nil)
                            transaction.disablesAnimations = true
                            withTransaction(transaction) { proxy.scrollTo("chat-bottom-anchor", anchor: .bottom) }
                        } else {
                            if showJump == frame.atEnd { showJump = !frame.atEnd }
                            if frame.atEnd && hasUnseenReply { hasUnseenReply = false }
                        }
                    }
                }
                .background(ToolrollPalette.codeBg)
                .overlay(alignment: .bottom) {
                    if showJump && !thread.messages.isEmpty {
                        Button {
                            hasUnseenReply = false
                            let still = reduceMotion || WorkspaceThemeEngine.shared.config.reducedMotion || chatScroll.scrolling
                            withAnimation(still ? nil : .spring(response: DesignTokens.motionPage, dampingFraction: 1)) {
                                proxy.scrollTo("chat-bottom-anchor", anchor: .bottom)
                            }
                        } label: {
                            HStack(spacing: 6) {
                                Image(systemName: "chevron.down")
                                    .font(.system(size: 11, weight: .semibold))
                                    .foregroundStyle(ToolrollPalette.ink)
                                Text(hasUnseenReply ? "New reply" : "Scroll to end")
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
                        .help(hasUnseenReply ? "New reply" : "Scroll to end")
                        .accessibilityLabel(hasUnseenReply ? "Jump to new reply" : "Scroll to end")
                        .padding(.bottom, composerOverlayHeight + 12)
                        .transition(.opacity)
                    }
                }
                .onAppear {
                    proxy.scrollTo("chat-bottom-anchor", anchor: .bottom)
                }
                .onChange(of: thread.messages.count) { _, _ in
                    if showJump { hasUnseenReply = true }
                }
                .onChange(of: thread.messages.last?.text.count) { _, _ in
                    if showJump { hasUnseenReply = true }
                }
                .onDisappear {
                    chatScroll.last = nil
                    showJump = false
                    hasUnseenReply = false
                }
            }

            VStack(spacing: 6) {
                if store.isWaitingToOpenDirectChatTerminal(thread.id) {
                    HStack(spacing: 10) {
                        ProgressView().controlSize(.small)
                        Text(store.sessionView(for: thread.id)?.switchingHeadline ?? SessionViewWords.waitingToSwitchLabel)
                            .font(.callout)
                            .foregroundStyle(ToolrollPalette.ink)
                            .lineLimit(1)
                        Spacer(minLength: 8)
                        Button("Cancel") {
                            store.cancelWaitingToOpenDirectChatTerminal(thread.id)
                        }
                        .buttonStyle(KitButtonStyle(.ghost, compact: true))
                    }
                    .padding(.horizontal, 14)
                    .padding(.vertical, 8)
                    .background(.ultraThinMaterial, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
                    .overlay {
                        RoundedRectangle(cornerRadius: 12, style: .continuous)
                            .strokeBorder(ToolrollPalette.line.opacity(0.45), lineWidth: 0.75)
                    }
                    .pageColumn()
                }

                if let prompt = store.sessionView(for: thread.id)?.pendingPrompt {
                    HStack(spacing: 10) {
                        StatusGlyph(tone: .needs)
                        Text(prompt.chatHeadline(agentName: thread.agentName))
                            .font(.callout.weight(.medium))
                            .foregroundStyle(ToolrollPalette.ink)
                            .lineLimit(2)
                            .fixedSize(horizontal: false, vertical: true)
                        Spacer(minLength: 8)
                        Button(SessionViewWords.answerInTerminalLabel) {
                            store.setChatThreadViewMode(.terminal, for: thread.id)
                        }
                        .buttonStyle(.bordered)
                        .controlSize(.small)
                    }
                    .padding(.horizontal, 14)
                    .padding(.vertical, 9)
                    .background(DesignTokens.surfaceQuestion, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
                    .overlay {
                        RoundedRectangle(cornerRadius: 12, style: .continuous)
                            .strokeBorder(ToolrollPalette.line.opacity(0.45), lineWidth: 0.75)
                    }
                    .pageColumn()
                }

                ZStack {
                    if let step = thread.pendingStep {
                        TurboStepCard(store: store, threadID: thread.id, step: step,
                                      count: thread.guardrails?.pending.count ?? 1)
                            .id("\(step.id)-\(step.digest)")
                            .transition(.identity)
                    }
                }
                .layoutPriority(1)

                if store.chatMode(for: thread.id) != .terminal {
                    MacLiveShelf(store: store, pane: shelfPane, decision: thread.pendingStep != nil).equatable()
                        .pageColumn()
                }

                if !slashMatches.isEmpty {
                    SlashCommandMenu(
                        items: slashMatches,
                        selectedIndex: slashIndex,
                        onSelect: { applySlashCommand($0) },
                        onDismiss: { slashDismissedText = currentReplyText }
                    )
                    .pageColumn()
                    .transition(.opacity.combined(with: .move(edge: .bottom)))
                }

                if thread.moveSaved {
                    HStack {
                        Text("Move saved. This copy is read-only.")
                        Button("Open on paired Mac…") { showMovedChat = true }
                    }
                    .padding()
                    .sheet(isPresented: $showMovedChat) { MacDevicesSheet(store: store, thread: thread.id) }
                } else if let from = thread.moveHeld {
                    HeldMoveBar(from: from) { showHeldFiles = true }
                        .pageColumn()
                        .padding(.bottom, 12)
                        .sheet(isPresented: $showHeldFiles) { HeldMoveSheet(store: store, thread: thread.id, from: from) }
                } else {
                    composerFooter
                }
            }
            .onGeometryChange(for: CGFloat.self) { $0.size.height } action: { composerOverlayHeight = max(68, $0) }
        }
        .shelfPane(store, shelfPane, focused: replyFocused || paneFocused == true)
        .onGeometryChange(for: CGSize.self) { $0.size } action: { chatSize = $0 }
    }

    private var chatModeGlassSwitch: some View {
        let sv = store.sessionView(for: thread.id)
        let offersTerminal = sv?.offersTerminal ?? true
        return DirectChatModeSegmentedControl(
            selection: store.chatMode(for: thread.id),
            offersTerminal: offersTerminal,
            unavailableReason: sv?.unavailableHelpText,
            onSelect: { store.setChatThreadViewMode($0, for: thread.id) }
        )
        .fixedSize()
        .help(offersTerminal ? "Chat or Terminal (⌘T), Split (⌥⌘T)" : (sv?.unavailableHelpText ?? SessionViewWords.defaultUnavailableReason))
    }

    private var workspaceStatusStrip: some View {
        Group {
            if let rules = thread.guardrails {
                ViewThatFits(in: .horizontal) {
                    HStack(spacing: 8) {
                        ThreadBreadcrumbView(project: thread.projectName, title: thread.title)
                        Spacer(minLength: 8)
                        chatModeGlassSwitch
                        branchLabel
                        turboButton(rules.line, paused: rules.state == "paused")
                        workspaceFacts
                    }
                    HStack(spacing: 8) {
                        ThreadBreadcrumbView(project: thread.projectName, title: thread.title)
                        Spacer(minLength: 6)
                        chatModeGlassSwitch
                        turboButton(rules.line, paused: rules.state == "paused")
                    }
                }
            } else {
                ViewThatFits(in: .horizontal) {
                    HStack(spacing: 8) {
                        ThreadBreadcrumbView(project: thread.projectName, title: thread.title)
                        Spacer(minLength: 8)
                        chatModeGlassSwitch
                        branchLabel
                        postureButton
                        workspaceFacts
                    }
                    HStack(spacing: 8) {
                        ThreadBreadcrumbView(project: thread.projectName, title: thread.title)
                        Spacer(minLength: 6)
                        chatModeGlassSwitch
                        branchLabel
                    }
                }
            }
        }
        .padding(.horizontal, 16)
        .padding(.vertical, 8)
        .background(ToolrollPalette.codeBg)
        .overlay(alignment: .bottom) { HairlineDivider() }
    }

    private func turboButton(_ line: String, paused: Bool) -> some View {
        Button { isPosturePopoverOpen.toggle() } label: {
            Text(verbatim: line)
                .font(.callout.weight(paused ? .semibold : .medium))
                .foregroundStyle(paused ? ToolrollPalette.ink : ToolrollPalette.muted)
                .padding(.horizontal, 7)
                .frame(minHeight: 28)
                .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .popover(isPresented: $isPosturePopoverOpen, arrowEdge: .bottom) {
            if let rules = thread.guardrails {
                TurboPopover(store: store, threadID: thread.id, rules: rules)
            }
        }
    }

    @ViewBuilder private var branchLabel: some View {
        if !thread.branch.isEmpty {
            HStack(spacing: 4) {
                Image(systemName: "arrow.triangle.branch")
                    .font(.system(size: 9.5))
                Text(thread.branch)
                    .font(.system(size: 10.5, design: .monospaced))
                    .lineLimit(1)
            }
            .foregroundStyle(ToolrollPalette.muted)
            .padding(.horizontal, 7)
            .padding(.vertical, 3)
            .help("Isolated local clone — cannot modify your main repo refs, hooks, or config")
        }
    }

    private var postureButton: some View {
        Button {
            isPosturePopoverOpen.toggle()
        } label: {
            HStack(spacing: 4) {
                Image(systemName: "info.circle")
                    .foregroundStyle(ToolrollPalette.muted)
                Text(thread.posture.summary)
                    .font(.system(size: 10.5, weight: .medium))
                    .foregroundStyle(ToolrollPalette.muted)
            }
            .padding(.horizontal, 7)
            .padding(.vertical, 3)
        }
        .buttonStyle(.plain)
        .popover(isPresented: $isPosturePopoverOpen, arrowEdge: .bottom) {
            VStack(alignment: .leading, spacing: 6) {
                Text(thread.posture.detail)
                    .font(.system(size: 11.5))
                    .foregroundStyle(ToolrollPalette.muted)
                    .fixedSize(horizontal: false, vertical: true)
                Text("Ship (⌘⏎) applies changes from the chat’s copy to the project.")
                    .font(.system(size: 11))
                    .foregroundStyle(ToolrollPalette.muted)
                    .fixedSize(horizontal: false, vertical: true)
            }
            .padding(12)
            .frame(width: 280)
            .workspaceBackground()
        }
    }

    @ViewBuilder private var workspaceFacts: some View {
        if let usage = thread.usage, usage.contextTokens > 0 || usage.totalTokens > 0 {
            contextUsagePill(usage)
        }

        if store.directChatBackgroundOn {
            HStack(spacing: 4) {
                Image(systemName: "checkmark").accessibilityHidden(true)
                Text("Background on")
                    .font(.system(size: 10.5))
                    .foregroundStyle(ToolrollPalette.muted)
            }
            .help("Chats keep running even if you close Toolroll")
        }
    }

    private func contextUsagePill(_ usage: DirectChatUsage) -> some View {
        let frac = usage.contextFraction ?? 0
        let gaugeColor: Color = frac >= 0.90
            ? ToolrollPalette.danger
            : (frac >= 0.75 ? ToolrollPalette.warning : ToolrollPalette.live)
        return Button {
            isUsagePopoverOpen.toggle()
        } label: {
            HStack(spacing: 6) {
                if usage.contextWindow != nil {
                    ZStack(alignment: .leading) {
                        Capsule()
                            .fill(ToolrollPalette.line)
                            .frame(width: 28, height: 4)
                        Capsule()
                            .fill(gaugeColor)
                            .frame(width: max(2, 28 * min(1, frac)), height: 4)
                    }
                }
                Text(usage.compactContextLabel)
                    .font(.system(size: 10.5, weight: .medium))
                    .foregroundStyle(ToolrollPalette.muted)
                    .monospacedDigit()
            }
            .padding(.horizontal, 8)
            .padding(.vertical, 3)
        }
        .buttonStyle(.plain)
        .help("Context window & token usage")
        .popover(isPresented: $isUsagePopoverOpen, arrowEdge: .bottom) {
            VStack(alignment: .leading, spacing: 10) {
                HStack {
                    Text("Context & Tokens")
                        .font(.system(size: 12, weight: .semibold))
                        .foregroundStyle(ToolrollPalette.ink)
                    Spacer()
                    Text(store.directChatModelLabel(provider: thread.pickerChoice, modelId: thread.modelId))
                        .font(.system(size: 10.5))
                        .foregroundStyle(ToolrollPalette.muted)
                }

                if let window = usage.contextWindow, window > 0 {
                    VStack(alignment: .leading, spacing: 4) {
                        HStack {
                            Text("Context window")
                                .font(.system(size: 11))
                                .foregroundStyle(ToolrollPalette.muted)
                            Spacer()
                            Text("\(usage.contextTokens.formatted()) / \(window.formatted())")
                                .font(.system(size: 11))
                                .foregroundStyle(ToolrollPalette.ink)
                        }
                        GeometryReader { geo in
                            ZStack(alignment: .leading) {
                                Capsule().fill(ToolrollPalette.line)
                                Capsule()
                                    .fill(gaugeColor)
                                    .frame(width: max(3, geo.size.width * min(1, frac)))
                            }
                        }
                        .frame(height: 5)
                    }
                }

                HairlineDivider()

                VStack(alignment: .leading, spacing: 4) {
                    usageMetricRow("Input", value: usage.inputTokens.formatted())
                    usageMetricRow("Cached", value: usage.cacheReadTokens.formatted())
                    if usage.cacheCreationTokens > 0 {
                        usageMetricRow("Cache write", value: usage.cacheCreationTokens.formatted())
                    }
                    usageMetricRow("Output", value: usage.outputTokens.formatted())
                    if usage.thinkingTokens > 0 {
                        usageMetricRow("Thinking tokens", value: usage.thinkingTokens.formatted())
                    }
                    if let cost = usage.costUsd {
                        usageMetricRow("Estimated cost", value: String(format: "$%.3f", cost))
                    }
                }
            }
            .padding(12)
            .frame(width: 280)
            .workspaceBackground()
        }
    }

    private func usageMetricRow(_ label: String, value: String) -> some View {
        HStack {
            Text(label)
                .font(.system(size: 11))
                .foregroundStyle(ToolrollPalette.muted)
            Spacer()
            Text(value)
                .font(.system(size: 11))
                .foregroundStyle(ToolrollPalette.ink)
                .monospacedDigit()
        }
    }

    private var backgroundServiceBanner: some View {
        HStack(spacing: 8) {
            Image(systemName: "bolt.horizontal.circle")
                .font(.system(size: 11.5))
                .foregroundStyle(ToolrollPalette.live)
            Text("Keep chats running if you close Toolroll by turning on the background service.")
                .font(.system(size: 11.5))
                .foregroundStyle(ToolrollPalette.ink.opacity(0.9))
                .lineLimit(1)
            Spacer()
            Button(store.isUpdatingBackgroundService ? "Enabling…" : "Turn On Background") {
                Task { _ = await store.setBackgroundServiceEnabled(true) }
            }
            .buttonStyle(KitButtonStyle(.ghost, compact: true))
            .disabled(store.isUpdatingBackgroundService)
            Button {
                store.dismissBackgroundServiceBanner()
            } label: {
                Image(systemName: "xmark")
                    .font(.system(size: 9.5, weight: .semibold))
                    .foregroundStyle(ToolrollPalette.muted)
            }
            .buttonStyle(.plain)
            .help("Dismiss")
        }
        .padding(.horizontal, 16)
        .padding(.vertical, 7)
        .workspaceStrip(ToolrollPalette.raised)
    }

    private func gitRepairBanner(_ errorText: String) -> some View {
        HStack(spacing: 10) {
            Image(systemName: "wrench.and.screwdriver.fill")
                .font(.system(size: 12))
                .foregroundStyle(ToolrollPalette.cautionText)
            Text(errorText)
                .font(.system(size: 11.5))
                .foregroundStyle(ToolrollPalette.ink)
                .lineLimit(2)
            Spacer()
            Button("Repair git binding") {
                Task { [sender = store.sender] in await store.repairChatGitBinding(threadId: thread.id, from: sender) }
            }
            .buttonStyle(KitButtonStyle(thread.pendingStep == nil ? .primary : .ghost, compact: true))
            .disabled(isRunning)
        }
        .padding(.horizontal, 16)
        .padding(.vertical, 8)
        .workspaceStrip(ToolrollPalette.warning.opacity(0.10))
    }

    private var mainDirtyBanner: some View {
        HStack(spacing: 8) {
            Image(systemName: "doc.on.doc")
                .font(.system(size: 11.5))
                .foregroundStyle(ToolrollPalette.live)
            Text("Main checkout had \(thread.mainDirtyFiles.count) uncommitted \(thread.mainDirtyFiles.count == 1 ? "file" : "files") when this chat started.")
                .font(.system(size: 11.5))
                .foregroundStyle(ToolrollPalette.ink.opacity(0.9))
                .lineLimit(1)
            Spacer()
            Button("Bring in my uncommitted changes") {
                Task { [sender = store.sender] in await store.applyMainEditsToChat(threadId: thread.id, from: sender) }
            }
            .buttonStyle(KitButtonStyle(.ghost, compact: true))
            .disabled(isRunning)
            Button {
                store.dismissMainDirtyNotice(threadId: thread.id)
            } label: {
                Image(systemName: "xmark")
                    .font(.system(size: 9.5, weight: .semibold))
                    .foregroundStyle(ToolrollPalette.muted)
            }
            .buttonStyle(.plain)
            .help("Dismiss")
        }
        .padding(.horizontal, 16)
        .padding(.vertical, 7)
        .workspaceStrip(ToolrollPalette.raised)
    }

    private func shipStatusBanner(_ ship: ToolrollCore.DirectChatShipSummary) -> some View {
        let tone: TaskStatusTone = switch ship.state {
        case "merged", "kept": .finished
        case "failed": .failed
        case "running", "working", "checking", "merging": .running
        default: .unknown
        }
        return HStack(spacing: 8) {
            StatusGlyph(tone: tone)
            Text("Ship #\(ship.seq) · \(ship.statusLabel)")
                .font(.system(size: 11.5, weight: .semibold))
                .foregroundStyle(ToolrollPalette.ink)
            Text("\(ship.branch) (\(ship.shortSha))")
                .font(.system(size: 11, design: .monospaced))
                .foregroundStyle(ToolrollPalette.muted)
                .lineLimit(1)
            if let detail = ship.detail, !detail.isEmpty {
                Text("· \(detail)")
                    .font(.system(size: 11))
                    .foregroundStyle(ToolrollPalette.muted)
                    .lineLimit(1)
                    .truncationMode(.tail)
            }
            Spacer()
            if let prUrl = ship.prUrl, !prUrl.isEmpty {
                Button("Open PR") {
                    store.openExternalURL(prUrl)
                }
                .buttonStyle(KitButtonStyle(.ghost, compact: true))
            }
            if let taskId = ship.taskId, !taskId.isEmpty {
                Button("View task") {
                    Task { await store.selectTask(taskId) }
                }
                .buttonStyle(KitButtonStyle(.ghost, compact: true))
            }
            if ship.canCancel {
                Button("Cancel auto-merge") {
                    Task { [sender = store.sender] in await store.cancelChatShip(threadId: thread.id, shipId: ship.id, from: sender) }
                }
                .buttonStyle(KitButtonStyle(.ghost, compact: true))
            }
        }
        .padding(.horizontal, 16)
        .padding(.vertical, 7)
    }

    private var chatDiffMatchTargets: [String] {
        guard isDiffFindOpen else { return [] }
        let files = visibleParsedDiffFiles
        return files.flatMap { file -> [String] in
            if diffDisplayMode == .sideBySide {
                let sbs = cachedSideBySideByPath[file.path] ?? []
                return DiffReviewLayout.matchingRowIDs(in: sbs, query: diffFindQuery).map { "\(file.path)|\($0)" }
            }
            let rows = cachedDiffRowsByPath[file.path] ?? []
            return DiffReviewLayout.matchingRowIDs(in: rows, query: diffFindQuery).map { "\(file.path)|\($0)" }
        }
    }

    private var chatDiffHunkTargets: [String] {
        let files = visibleParsedDiffFiles
        return files.flatMap { file -> [String] in
            if diffDisplayMode == .sideBySide {
                let sbs = cachedSideBySideByPath[file.path] ?? []
                return DiffReviewLayout.hunkAnchorIDs(in: sbs).map { "\(file.path)|\($0)" }
            }
            let rows = cachedDiffRowsByPath[file.path] ?? []
            return DiffReviewLayout.hunkAnchorIDs(in: rows).map { "\(file.path)|\($0)" }
        }
    }

    private func jumpChatDiff(to compositeID: String) {
        diffScrollTargetID = compositeID
        diffScrollTick &+= 1
    }

    private func stepChatDiffMatch(delta: Int) {
        let ids = chatDiffMatchTargets
        guard !ids.isEmpty else { return }
        diffActiveMatchIndex = (diffActiveMatchIndex + delta + ids.count) % ids.count
        jumpChatDiff(to: ids[diffActiveMatchIndex])
    }

    private func stepChatDiffHunk(delta: Int) {
        let anchors = chatDiffHunkTargets
        guard !anchors.isEmpty else { return }
        if diffActiveHunkIndex < 0 {
            diffActiveHunkIndex = delta >= 0 ? 0 : anchors.count - 1
        } else {
            diffActiveHunkIndex = (diffActiveHunkIndex + delta + anchors.count) % anchors.count
        }
        jumpChatDiff(to: anchors[diffActiveHunkIndex])
    }

    private func stepChatFile(_ delta: Int) {
        let paths = activeScopedDiff.changedFiles
        guard !paths.isEmpty else { return }
        let index = paths.firstIndex { $0 == selectedDiffFileFilter } ?? (delta > 0 ? -1 : 0)
        selectedDiffFileFilter = paths[(index + delta + paths.count) % paths.count]
        diffActiveHunkIndex = -1
        diffActiveMatchIndex = 0
    }

    private var diffPreviewDrawer: some View {
        let shownDiff = activeScopedDiff
        let parsed = visibleParsedDiffFiles
        let activePatch = activeDiffRawText
        let commentIndex = MacDiffCommentIndex(
            saved: [],
            queued: queuedReviewComments,
            scope: store.chatDiffScope,
            patch: activePatch
        )
        let matchTargets = chatDiffMatchTargets
        let activeCompositeMatch: String? = matchTargets.isEmpty ? nil : matchTargets[min(max(0, diffActiveMatchIndex), matchTargets.count - 1)]
        let visibleFileLimit = 12
        let visibleFiles: [String] = {
            var base = Array(shownDiff.changedFiles.prefix(visibleFileLimit))
            if let chosen = selectedDiffFileFilter,
               shownDiff.changedFiles.contains(chosen),
               !base.contains(chosen) {
                base.append(chosen)
            }
            return base
        }()
        let overflowFiles = shownDiff.changedFiles.filter { !visibleFiles.contains($0) }

        return VStack(alignment: .leading, spacing: 8) {
            HStack(spacing: 8) {
                Text("Changes (\(shownDiff.changedFiles.count))")
                    .font(.system(size: 11.5, weight: .semibold))
                    .foregroundStyle(ToolrollPalette.ink)

                Spacer()

                Button("Ship") {
                    Task { await store.openChatShipSheet(threadId: thread.id) }
                }
                .buttonStyle(KitButtonStyle(thread.pendingStep == nil ? .primary : .ghost, compact: true))
                .help("Merge or save branch")
                .disabled(isRunning)
                Button("Refresh") {
                    Task { await store.refreshDirectChatDetail(threadId: thread.id) }
                }
                .buttonStyle(.plain)
                .font(.system(size: 11))
                .foregroundStyle(ToolrollPalette.muted)
                Button("Hide") { store.isChatDiffDrawerOpen = false }
                    .buttonStyle(.plain)
                    .font(.system(size: 11))
                    .foregroundStyle(ToolrollPalette.muted)
            }
            HStack(spacing: 4) {
                HStack(spacing: 2) {
                    ForEach(DiffScopeMode.allCases, id: \.self) { mode in
                        let active = store.chatDiffScope == mode
                        Button {
                            clearChatDiffSelection()
                            selectedDiffFileFilter = nil
                            diffActiveHunkIndex = -1
                            Task { await store.setChatDiffScope(mode, threadId: thread.id) }
                        } label: {
                            Text(mode.title)
                                .font(.system(size: 10.5, weight: active ? .semibold : .regular))
                                .foregroundStyle(active ? ToolrollPalette.ink : ToolrollPalette.muted)
                                .padding(.horizontal, 7)
                                .padding(.vertical, 2.5)
                                .background(active ? ToolrollPalette.ground : Color.clear, in: RoundedRectangle(cornerRadius: 4, style: .continuous))
                        }
                        .buttonStyle(.plain)
                        .accessibilityAddTraits(active ? .isSelected : [])
                    }
                }
                .padding(2)
                .background(ToolrollPalette.field, in: RoundedRectangle(cornerRadius: DesignTokens.radiusSm, style: .continuous))

                if shownDiff.changedFiles.count > 1 {
                    Button { stepChatFile(-1) } label: { Image(systemName: "chevron.left") }
                        .buttonStyle(ToolrollIconButtonStyle(size: 22))
                        .keyboardShortcut("[", modifiers: [.command, .option, .shift])
                        .accessibilityLabel("Previous file")
                        .help("Previous file (⇧⌥⌘[)")
                    Button { stepChatFile(1) } label: { Image(systemName: "chevron.right") }
                        .buttonStyle(ToolrollIconButtonStyle(size: 22))
                        .keyboardShortcut("]", modifiers: [.command, .option, .shift])
                        .accessibilityLabel("Next file")
                        .help("Next file (⇧⌥⌘])")
                }

                if !parsed.isEmpty {
                    HStack(spacing: 2) {
                        ForEach(DiffDisplayMode.allCases) { mode in
                            let active = diffDisplayMode == mode
                            Button {
                                diffDisplayMode = mode
                            } label: {
                                Image(systemName: mode == .unified ? "rectangle.grid.1x2" : "rectangle.split.2x1")
                                    .font(.system(size: 10, weight: active ? .semibold : .regular))
                                    .foregroundStyle(active ? ToolrollPalette.ink : ToolrollPalette.muted)
                                    .frame(width: 22, height: 18)
                                    .background(active ? ToolrollPalette.ground : Color.clear, in: RoundedRectangle(cornerRadius: 4, style: .continuous))
                            }
                            .buttonStyle(.plain)
                            .help(mode.title)
                            .accessibilityLabel(mode.title)
                            .accessibilityAddTraits(active ? .isSelected : [])
                        }
                    }
                    .padding(2)
                    .background(ToolrollPalette.field, in: RoundedRectangle(cornerRadius: DesignTokens.radiusSm, style: .continuous))

                    if parsed.contains(where: { !$0.hunks.isEmpty }) {
                        Button { stepChatDiffHunk(delta: -1) } label: {
                            Image(systemName: "arrow.up")
                                .font(.system(size: 10, weight: .semibold))
                        }
                        .buttonStyle(ToolrollIconButtonStyle(size: 20))
                        .keyboardShortcut("[", modifiers: [.command, .option])
                        .help("Previous change (⌥⌘[)")
                        .accessibilityLabel("Previous change")

                        Button { stepChatDiffHunk(delta: 1) } label: {
                            Image(systemName: "arrow.down")
                                .font(.system(size: 10, weight: .semibold))
                        }
                        .buttonStyle(ToolrollIconButtonStyle(size: 20))
                        .keyboardShortcut("]", modifiers: [.command, .option])
                        .help("Next change (⌥⌘])")
                        .accessibilityLabel("Next change")
                    }

                    Button {
                        isDiffFindOpen = true
                        diffFindFocused = true
                    } label: {
                        Image(systemName: "magnifyingglass")
                            .font(.system(size: 10.5))
                    }
                    .buttonStyle(ToolrollIconButtonStyle(size: 20))
                    .keyboardShortcut("f", modifiers: [.command])
                    .help("Find in diff (⌘F)")
                    .accessibilityLabel("Find in diff")
                }
            }

            if !shownDiff.changedFiles.isEmpty {
                ScrollView(.horizontal, showsIndicators: false) {
                    HStack(spacing: 6) {
                        diffFilterChip(label: "All (\(shownDiff.changedFiles.count))", isSelected: selectedDiffFileFilter == nil) {
                            selectedDiffFileFilter = nil
                            diffActiveHunkIndex = -1
                        }
                        ForEach(visibleFiles, id: \.self) { file in
                            let queuedCount = commentIndex.queuedCount(for: file)
                            let chipLabel = queuedCount > 0
                                ? "\((file as NSString).lastPathComponent) (\(queuedCount))"
                                : (file as NSString).lastPathComponent
                            diffFilterChip(
                                label: chipLabel,
                                filePath: file,
                                isSelected: selectedDiffFileFilter == file
                            ) {
                                selectedDiffFileFilter = (selectedDiffFileFilter == file) ? nil : file
                                diffActiveHunkIndex = -1
                            }
                            .help(file)
                        }
                        if !overflowFiles.isEmpty {
                            Menu("+\(overflowFiles.count) more") {
                                ForEach(overflowFiles, id: \.self) { file in
                                    Button(file) {
                                        selectedDiffFileFilter = file
                                        diffActiveHunkIndex = -1
                                    }
                                }
                            }
                            .menuStyle(.borderlessButton)
                            .font(.system(size: 10.5, weight: .medium))
                            .foregroundStyle(ToolrollPalette.muted)
                            .fixedSize()
                        }
                    }
                }
            }

            if isDiffFindOpen && !parsed.isEmpty {
                MacDiffFindBar(
                    query: $diffFindQuery,
                    matchCount: matchTargets.count,
                    activeIndex: diffActiveMatchIndex,
                    isFocused: $diffFindFocused,
                    onPrevious: { stepChatDiffMatch(delta: -1) },
                    onNext: { stepChatDiffMatch(delta: 1) },
                    onClose: {
                        isDiffFindOpen = false
                        diffFindQuery = ""
                    }
                )
                .clipShape(RoundedRectangle(cornerRadius: DesignTokens.radiusSm, style: .continuous))
            }

            if !parsed.isEmpty {
                ScrollViewReader { proxy in
                    ScrollView {
                        VStack(alignment: .leading, spacing: 8) {
                            ForEach(parsed) { file in
                                chatDiffFileSection(
                                    file: file,
                                    commentIndex: commentIndex,
                                    activeCompositeMatch: activeCompositeMatch
                                )
                            }
                        }
                        .padding(6)
                    }
                    .frame(maxHeight: 280)
                    .background(ToolrollPalette.codeBg, in: RoundedRectangle(cornerRadius: DesignTokens.radiusMd, style: .continuous))
                    .onChange(of: diffScrollTick) { _, _ in
                        guard let target = diffScrollTargetID else { return }
                        withAnimation(reduceMotion ? nil : .snappy(duration: DesignTokens.motionFast, extraBounce: 0)) {
                            proxy.scrollTo(target, anchor: .center)
                        }
                    }
                }
            } else if let path = selectedDiffFileFilter {
                Text("No preview for \(path).")
                    .font(.callout)
                    .foregroundStyle(ToolrollPalette.muted)
                    .fixedSize(horizontal: false, vertical: true)
            } else if !activePatch.isEmpty {
                ScrollView {
                    LazyVStack(alignment: .leading, spacing: 1) {
                        ForEach(Array(activePatch.components(separatedBy: "\n").enumerated()), id: \.offset) { _, line in
                            Text(line.isEmpty ? " " : line)
                                .font(.system(size: 10.5, design: .monospaced))
                                .foregroundStyle(diffLineForeground(line))
                                .frame(maxWidth: .infinity, alignment: .leading)
                                .padding(.horizontal, 6)
                                .padding(.vertical, 0.5)
                                .background(diffLineBackground(line))
                        }
                    }
                    .textSelection(.enabled)
                    .padding(.vertical, 6)
                }
                .frame(maxHeight: 240)
                .background(ToolrollPalette.codeBg, in: RoundedRectangle(cornerRadius: DesignTokens.radiusMd, style: .continuous))
            } else if store.chatDiffScope == .turn {
                Text("The last turn made no file changes. Switch to Branch to see earlier changes.")
                    .font(.system(size: 11))
                    .foregroundStyle(ToolrollPalette.muted)
                    .padding(.vertical, 6)
            }

            if !queuedReviewComments.isEmpty {
                chatReviewBatchBar
            }
        }
        .padding(.horizontal, 16)
        .padding(.vertical, 10)
        .background(ToolrollPalette.raised)
        .onChange(of: shownDiff.changedFiles) { _, files in
            if let path = selectedDiffFileFilter, !files.contains(path), selectionPatch == nil {
                selectedDiffFileFilter = nil
            }
        }
        .onChange(of: selectedDiffFileFilter) { _, next in
            if let next, next != diffSelectionFile { clearChatDiffSelection() }
            diffActiveMatchIndex = 0
        }
        .onChange(of: diffFindQuery) { _, _ in
            diffActiveMatchIndex = 0
            if let first = chatDiffMatchTargets.first { jumpChatDiff(to: first) }
        }
    }

    private func chatDiffFileSection(
        file: ParsedUnifiedDiffFile,
        commentIndex: MacDiffCommentIndex,
        activeCompositeMatch: String?
    ) -> some View {
        let rows = cachedDiffRowsByPath[file.path] ?? []
        let sideBySide = cachedSideBySideByPath[file.path] ?? []
        let activeRange = chatSelectionRange(for: file.path)
        let draft = store.chats.reviewDraft(scope: "chat:\(thread.id):\(store.chatDiffScope.rawValue)",
                                            path: file.path, old: quoteOld, anchor: diffSelectionStart)
        let quoteText = activeRange.flatMap { DiffReviewEngine.messageQuote(path: file.path, range: $0, old: quoteOld, lines: file.hunks.flatMap(\.lines)) }
        let selectionWarning: String? = {
            guard activeRange != nil else { return nil }
            if selectionPatch != activeScopedDiff.diffText {
                return "The diff changed. This comment will quote the earlier line."
            }
            if quoteText == nil {
                return "Choose lines in one section of the diff."
            }
            return nil
        }()
        let activeMatchInFile: String? = {
            guard let activeCompositeMatch, activeCompositeMatch.hasPrefix("\(file.path)|") else { return nil }
            return String(activeCompositeMatch.dropFirst(file.path.count + 1))
        }()

        return VStack(alignment: .leading, spacing: 0) {
            HStack(spacing: 6) {
                FileTypeIcon(path: file.path, size: 12)
                Text(file.path)
                    .font(.system(size: 10.5, weight: .semibold, design: .monospaced))
                    .foregroundStyle(ToolrollPalette.ink)
                    .lineLimit(1)
                    .truncationMode(.middle)
                if file.added > 0 {
                    Text("+\(file.added)")
                        .font(.system(size: 10, design: .monospaced))
                        .foregroundStyle(ToolrollPalette.success)
                }
                if file.removed > 0 {
                    Text("−\(file.removed)")
                        .font(.system(size: 10, design: .monospaced))
                        .foregroundStyle(ToolrollPalette.danger)
                }
                Spacer()
                MacDiffFileActions(store: store, project: thread.projectName, path: file.path)
            }
            .padding(.horizontal, 8)
            .padding(.vertical, 5)
            .background(ToolrollPalette.raised)

            MacDiffCodeView(
                rows: rows,
                sideBySideRows: sideBySide,
                displayMode: diffDisplayMode,
                quoteOld: quoteOld,
                selectedRange: activeRange,
                commentDraft: draft,
                comments: commentIndex,
                searchQuery: isDiffFindOpen ? diffFindQuery : "",
                activeMatchRowID: activeMatchInFile,
                loadingGapIDs: [],
                gapProblem: nil,
                compact: true,
                idPrefix: "\(file.path)|",
                canSaveInline: false,
                primaryQueueButton: thread.pendingStep == nil,
                canQuoteSelection: quoteText != nil,
                selectionWarning: selectionWarning,
                onSelectLine: { line, old, shift in
                    handleChatDiffLineClick(filePath: file.path, line: line, targetOld: old, shiftHeld: shift)
                },
                onUnfold: { foldID in
                    var set = unfoldedChatDiffByPath[file.path] ?? []
                    set.insert(foldID)
                    unfoldedChatDiffByPath[file.path] = set
                    rebuildChatDiffRows(file)
                },
                onExpandGap: nil,
                onQuote: {
                    guard let quote = quoteText else { return }
                    let draft = store.chatReplyDrafts[thread.id]?.text ?? ""
                    replyTextBinding.wrappedValue = draft.isEmpty ? quote : draft + "\n\n" + quote
                    replyFocused = true
                    clearChatDiffSelection()
                },
                onQueueComment: { text in
                    let note = text.trimmingCharacters(in: .whitespacesAndNewlines)
                    guard let range = activeRange, let quote = quoteText, !note.isEmpty else { return }
                    store.queueChatReviewComment(
                        threadId: thread.id,
                        comment: InlineDiffComment(
                            path: file.path,
                            line: range.lowerBound,
                            endLine: range.upperBound,
                            snippet: quote,
                            text: note,
                            old: quoteOld,
                            scope: store.chatDiffScope,
                            patch: selectionPatch
                        )
                    )
                    draft.wrappedValue = ""
                    clearChatDiffSelection()
                },
                onSaveComment: nil,
                onCancelComment: {
                    draft.wrappedValue = ""
                    clearChatDiffSelection()
                },
                onRemoveQueued: { id in
                    store.removeChatReviewComment(threadId: thread.id, id: id)
                }
            )
        }
        .clipShape(RoundedRectangle(cornerRadius: DesignTokens.radiusSm, style: .continuous))
    }

    private var chatReviewBatchBar: some View {
        let queued = queuedReviewComments
        return VStack(alignment: .leading, spacing: 6) {
            let changed = queued.contains { store.chatCommentChanged($0, threadId: thread.id) }
            if changed && !isDiffBatchExpanded {
                Text("The diff changed. Review the earlier lines before sending.").font(.caption)
            }
            if isDiffBatchExpanded {
                ScrollView {
                    ForEach(queued) { item in
                        HStack(alignment: .top, spacing: 6) {
                            VStack(alignment: .leading) {
                                if store.chatCommentChanged(item, threadId: thread.id) {
                                    Text("The diff changed since this comment.").font(.caption)
                                }
                                Text(verbatim: item.snippet ?? item.locationLabel).font(.caption.monospaced())
                                Text(verbatim: item.text).font(.body)
                            }
                            .fixedSize(horizontal: false, vertical: true)
                            Spacer()
                            Button {
                                store.removeChatReviewComment(threadId: thread.id, id: item.id)
                            } label: {
                                Image(systemName: "xmark")
                                    .font(.system(size: 9, weight: .semibold))
                                    .foregroundStyle(ToolrollPalette.muted)
                            }
                            .buttonStyle(.plain)
                            .accessibilityLabel("Remove comment")
                        }
                    }
                }
                .frame(maxHeight: 150)
            }

            HStack(spacing: 8) {
                Button {
                    withAnimation(reduceMotion || chatScroll.scrolling ? nil : WorkspaceThemeEngine.shared.snappyAnimation) {
                        isDiffBatchExpanded.toggle()
                    }
                } label: {
                    HStack(spacing: 4) {
                        Image(systemName: isDiffBatchExpanded ? "chevron.down" : "chevron.up")
                            .font(.system(size: 9, weight: .semibold))
                        Text(queued.count == 1 ? "1 comment" : "\(queued.count) comments")
                            .font(.system(size: 11, weight: .semibold))
                    }
                    .foregroundStyle(ToolrollPalette.ink)
                }
                .buttonStyle(.plain)

                Spacer()

                Button("Clear") {
                    store.clearChatReviewComments(threadId: thread.id)
                    isDiffBatchExpanded = false
                }
                .buttonStyle(.plain)
                .font(.system(size: 11))
                .foregroundStyle(ToolrollPalette.muted)

                Button(queued.count == 1 ? "Send comment" : "Send comments") {
                    Task { await store.sendQueuedChatReviewBatch(threadId: thread.id) }
                }
                .buttonStyle(KitButtonStyle(thread.pendingStep == nil ? .primary : .ghost, compact: true))
                .disabled(isRunning)
            }
        }
        .padding(.horizontal, 10)
        .padding(.vertical, 7)
    }

    private func diffFilterChip(label: String, filePath: String? = nil, isSelected: Bool, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            HStack(spacing: 5) {
                if let filePath {
                    FileTypeIcon(path: filePath, size: 11)
                }
                Text(label)
                    .font(.system(size: 10.5, weight: isSelected ? .semibold : .regular))
                    .foregroundStyle(isSelected ? ToolrollPalette.ink : ToolrollPalette.muted)
            }
            .padding(.horizontal, 8)
            .padding(.vertical, 3)
            .background(isSelected ? ToolrollPalette.ground : Color.clear, in: RoundedRectangle(cornerRadius: DesignTokens.radiusSm, style: .continuous))
            .toolrollHoverSurface(cornerRadius: DesignTokens.radiusSm, isSelected: isSelected)
        }
        .buttonStyle(.plain)
        .accessibilityAddTraits(isSelected ? .isSelected : [])
    }

    private func diffLineForeground(_ line: String) -> Color {
        if line.hasPrefix("+") && !line.hasPrefix("+++") { return ToolrollPalette.success }
        if line.hasPrefix("-") && !line.hasPrefix("---") { return ToolrollPalette.danger }
        if line.hasPrefix("@@") { return ToolrollPalette.live }
        if line.hasPrefix("diff --git") || line.hasPrefix("---") || line.hasPrefix("+++") { return ToolrollPalette.muted }
        return ToolrollPalette.ink.opacity(0.88)
    }

    private func diffLineBackground(_ line: String) -> Color {
        if line.hasPrefix("+") && !line.hasPrefix("+++") { return ToolrollPalette.success.opacity(0.10) }
        if line.hasPrefix("-") && !line.hasPrefix("---") { return ToolrollPalette.danger.opacity(0.10) }
        if line.hasPrefix("@@") { return ToolrollPalette.live.opacity(0.08) }
        return .clear
    }

    private var threadAttachmentsStrip: some View {
        VStack(alignment: .leading, spacing: 6) {
            Text("Attached to this chat")
                .font(.system(size: 11, weight: .semibold))
                .foregroundStyle(ToolrollPalette.muted)
            artifactGallery(thread.attachments)
        }
    }

    private func artifactDisplayLabel(_ artifact: DirectChatArtifact, index: Int) -> String {
        if artifact.filename.hasPrefix("tool-capture-") {
            return "Screenshot \(index + 1)"
        }
        return artifact.filename
    }

    private func artifactGallery(_ artifacts: [DirectChatArtifact]) -> some View {
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: 10) {
                ForEach(Array(artifacts.enumerated()), id: \.element.id) { idx, artifact in
                    DirectChatArtifactCard(
                        store: store,
                        artifact: artifact,
                        label: artifactDisplayLabel(artifact, index: idx)
                    ) {
                        lightboxSelection = DirectChatGallerySelection(
                            artifacts: artifacts,
                            initialIndex: idx
                        )
                    }
                    .id([store.pageSessionID.uuidString, artifact.url])
                }
            }
        }
    }

    @ViewBuilder
    private func messageRow(_ msg: AgentChatMessage) -> some View {
        if msg.role == .user {
            VStack(alignment: .leading, spacing: 6) {
                if let prev = msg.switchedFromProvider {
                    HStack(spacing: 5) {
                        Image(systemName: "arrow.left.arrow.right")
                            .font(.system(size: 9.5))
                        Text("Handed off from \(store.agentName(for: prev)) to \(thread.agentName)")
                            .font(.system(size: 10.5, weight: .medium))
                    }
                    .foregroundStyle(ToolrollPalette.muted)
                    .padding(.leading, 4)
                }
                let parsed = ComposerAttachmentStore.parseAttachedContext(from: msg.text)
                HStack(alignment: .top, spacing: 10) {
                    UserMonogramBadge(account: store.activeProfile.account, size: 22)
                    VStack(alignment: .leading, spacing: 8) {
                        if !parsed.body.isEmpty {
                            Text(parsed.body)
                                .font(.system(size: 13.5))
                                .lineSpacing(3)
                                .foregroundStyle(ToolrollPalette.chatBubbleInk)
                                .textSelection(.enabled)
                                .fixedSize(horizontal: false, vertical: true)
                        }
                        if !parsed.attachments.isEmpty {
                            MessageAttachmentStrip(
                                attachments: parsed.attachments,
                                inkColor: ToolrollPalette.chatBubbleInk
                            ) { imgs, idx in
                                localAttachmentPreview = (imgs, idx)
                                isLocalLightboxOpen = true
                            }
                        }
                    }
                    Spacer(minLength: 0)
                }
                .padding(.horizontal, 13)
                .padding(.vertical, 10)
                .background(ToolrollPalette.chatBubble, in: RoundedRectangle(cornerRadius: 11, style: .continuous))
                .overlay(RoundedRectangle(cornerRadius: 11, style: .continuous).strokeBorder(ToolrollPalette.chatBubbleBorder, lineWidth: 1))
            }
        } else {
            HStack(alignment: .top, spacing: 10) {
                ProviderBrandGlyph(provider: thread.provider.rawValue, size: 22)
                    .padding(.top, 1)

                VStack(alignment: .leading, spacing: 8) {
                    HStack(spacing: 6) {
                        Text(store.directChatModelLabel(provider: thread.pickerChoice, modelId: thread.modelId))
                            .font(.system(size: 12, weight: .semibold))
                            .tracking(-0.1)
                            .foregroundStyle(ToolrollPalette.ink)
                        if let eff = thread.effort, !eff.isEmpty {
                            Text(DirectChatEffortDisplay.label(for: eff))
                                .font(.system(size: 10, weight: .medium))
                                .foregroundStyle(ToolrollPalette.muted)
                                .padding(.horizontal, 6)
                                .padding(.vertical, 1.5)
                        }
                        if let u = msg.usage, !msg.isStreaming, u.outputTokens > 0 {
                            Text("\(DirectChatEffortDisplay.formatTokens(u.outputTokens)) out")
                                .font(.system(size: 10))
                                .foregroundStyle(ToolrollPalette.secondary(0.75))
                        }
                    }

                    if msg.isStreaming || !msg.tools.isEmpty {
                        liveActivityRow(for: msg)
                    }

                    if !msg.text.isEmpty {
                        if msg.isError {
                            Text(msg.text)
                                .font(.system(size: 13.5))
                                .foregroundStyle(ToolrollPalette.danger)
                                .textSelection(.enabled)
                                .lineSpacing(3)
                                .fixedSize(horizontal: false, vertical: true)
                        } else {
                            NativeMarkdownView(markdown: msg.text, compact: true, bodyFontSize: 13.5)
                                .frame(maxWidth: .infinity, alignment: .leading)
                                .contextMenu {
                                    let paths = gitDiff.changedFiles.filter { DiffReviewEngine.mentions($0, in: msg.text) }
                                    ForEach(paths, id: \.self) { path in
                                        Button(paths.count == 1 ? "Open diff" : "Open diff for \(path)") {
                                            clearChatDiffSelection()
                                            selectedDiffFileFilter = path
                                            store.isChatDiffDrawerOpen = true
                                            Task { await store.setChatDiffScope(.branch, threadId: thread.id) }
                                        }
                                    }
                                }
                        }
                    } else if msg.secretCard == nil && !msg.isStreaming && !msg.isError {
                        Text(msg.status == "stopped"
                             ? "Stopped."
                             : (msg.tools.isEmpty ? "Response was interrupted before finishing." : "Completed steps with no final text reply."))
                            .font(.system(size: 12.5))
                            .foregroundStyle(ToolrollPalette.muted)
                    }

                    if let card = msg.secretCard, let turn = msg.turnID {
                        let client = store.client
                        let opened = store.secrets(in: thread.id).entry(for: turn)
                        DirectSecretView(card: card, turn: turn, session: store.pageSessionID, read: store.settledReads[thread.id],
                                         enabled: store.isLocalSession && client != nil &&
                                         paneFocused != false && store.chatMode(for: thread.id) != .terminal, opened: opened,
                                         refresh: { await store.reloadTurbo(threadId: thread.id) },
                                         choices: { item in
                            guard let client, store.client === client, store.isLocalSession else { throw DirectSecretFailure.changed }
                            return try await client.directSecretChoices(threadId: thread.id, turn: turn, secretCard: card.id, item: item?.id)
                        }) { take in
                            guard let client, store.client === client, store.isLocalSession,
                                  let last = store.chatThreads.first(where: { $0.id == thread.id })?.messages.last,
                                  last.turnID == turn, last.secretCard == card
                            else { throw DirectSecretFailure.changed }
                            defer {
                                if store.client === client {
                                    Task { await store.reloadTurbo(threadId: thread.id) }
                                }
                            }
                            try await client.answerDirectSecret(threadId: thread.id, fields: take())
                        }
                        .id(card.id + (opened == nil ? "" : "-mine"))
                    }
                    if let patch = msg.failedPatch {
                        DisclosureGroup("Changes before the error") {
                            ScrollView([.horizontal, .vertical]) {
                                Text(verbatim: patch).font(.callout.monospaced()).textSelection(.enabled)
                            }
                            .frame(minHeight: 140, maxHeight: 320)
                        }
                    }
                    if !msg.artifacts.isEmpty {
                        artifactGallery(msg.artifacts)
                            .padding(.top, 2)
                    }
                }
                .frame(maxWidth: .infinity, alignment: .leading)
            }
            .padding(.horizontal, 2)
            .padding(.vertical, 4)
        }
    }

    private func liveActivityRow(for msg: AgentChatMessage) -> some View {
        let isExpanded = expandedToolMessageIds.contains(msg.id)
        let runningTool = msg.tools.last(where: { $0.status == "running" })
        let hasSteps = !msg.tools.isEmpty
        let isWritingText = msg.isStreaming && !msg.text.isEmpty && runningTool == nil

        return VStack(alignment: .leading, spacing: 6) {
            if hasSteps {
                Button {
                    withAnimation(reduceMotion || chatScroll.scrolling ? nil : WorkspaceThemeEngine.shared.snappyAnimation) {
                        if isExpanded {
                            expandedToolMessageIds.remove(msg.id)
                        } else {
                            expandedToolMessageIds.insert(msg.id)
                        }
                    }
                } label: {
                    HStack(spacing: 7) {
                        if msg.isStreaming && thread.pendingStep != nil {
                            StatusGlyph(tone: .needs)
                            Text("Needs you")
                        } else if msg.isStreaming {
                            ToolrollKineticLoader(provider: thread.provider.rawValue, height: 11, still: chatScroll.scrolling)
                                .frame(width: 12, height: 12)
                            Text(isWritingText ? "Writing reply…" : AgentChatToolEvent.liveStepHeadline(tool: runningTool ?? msg.tools.last))
                                .font(.system(size: 12, weight: .medium))
                                .foregroundStyle(ToolrollPalette.ink.opacity(0.85))
                                .lineLimit(1)
                                .truncationMode(.middle)
                            if msg.tools.count > 1 || isWritingText {
                                Text("· \(msg.tools.count) \(msg.tools.count == 1 ? "step" : "steps")")
                                    .font(.system(size: 11.5))
                                    .monospacedDigit()
                                    .foregroundStyle(ToolrollPalette.muted)
                                    .fixedSize()
                            }
                        } else {
                            Image(systemName: isExpanded ? "chevron.down" : "chevron.right")
                                .font(.system(size: 8.5, weight: .semibold))
                                .foregroundStyle(ToolrollPalette.muted)
                                .frame(width: 10)
                            Text("Worked through \(msg.tools.count) \(msg.tools.count == 1 ? "step" : "steps")")
                                .font(.system(size: 12, weight: .medium))
                                .monospacedDigit()
                                .foregroundStyle(ToolrollPalette.muted)
                        }

                        if msg.isStreaming {
                            Image(systemName: isExpanded ? "chevron.down" : "chevron.right")
                                .font(.system(size: 8.5, weight: .semibold))
                                .foregroundStyle(ToolrollPalette.secondary(0.8))
                        }

                        Spacer(minLength: 0)
                    }
                    .padding(.vertical, 3)
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)

                if isExpanded {
                    VStack(alignment: .leading, spacing: 5) {
                        ForEach(msg.tools) { tool in
                            HStack(spacing: 7) {
                                stepStatusIcon(tool.status)
                                    .frame(width: 12, height: 12)
                                Text(tool.name)
                                    .font(.system(size: 11.5, weight: .medium))
                                    .foregroundStyle(ToolrollPalette.ink.opacity(0.85))
                                if !tool.detail.isEmpty {
                                    Text(tool.detail)
                                        .font(.system(size: 11, design: .monospaced))
                                        .foregroundStyle(ToolrollPalette.muted)
                                        .lineLimit(1)
                                        .truncationMode(.middle)
                                }
                                Spacer(minLength: 0)
                            }
                        }
                    }
                    .padding(.leading, 10)
                    .padding(.vertical, 4)
                    .overlay(alignment: .leading) {
                        Rectangle()
                            .fill(ToolrollPalette.line)
                            .frame(width: 1)
                            .padding(.leading, 4)
                    }
                }
            } else if msg.isStreaming && thread.pendingStep != nil {
                HStack(spacing: 6) {
                    StatusGlyph(tone: .needs)
                    Text("Needs you").font(.callout)
                }
            } else if msg.isStreaming {
                KineticThinkingRow(provider: thread.provider.rawValue, label: msg.text.isEmpty ? "Thinking…" : "Writing reply…", still: chatScroll.scrolling)
            }
        }
    }

    @ViewBuilder
    private func stepStatusIcon(_ status: String) -> some View {
        switch status {
        case "running": StatusGlyph(tone: .running)
        case "error", "failed": StatusGlyph(tone: .failed)
        case "success", "completed", "done", "ok": StatusGlyph(tone: .finished)
        default: StatusGlyph(tone: .unknown)
        }
    }

    private var currentReplyText: String {
        store.chatReplyDrafts[thread.id]?.text ?? ""
    }

    private var slashCatalog: [SlashCommandItem] {
        var base: [SlashCommandItem] = thread.slashCommands.compactMap { cmd in
            guard let name = cmd.name, !name.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return nil }
            let kind = SlashCommandItem.Kind(rawValue: cmd.kind ?? "builtin") ?? .builtin
            return SlashCommandItem(
                name: name,
                usage: cmd.usage,
                description: cmd.description ?? "Run /\(name)",
                kind: kind,
                opensInTerminal: cmd.opensInTerminal == true || kind == .terminal,
                argsHint: cmd.argsHint
            )
        }
        if base.isEmpty {
            base = SlashCommandItem.directChatFallback
        }
        let existing = Set(base.map(\.name))
        for extra in SlashCommandItem.directChatWorkspaceExtras where !existing.contains(extra.name) {
            base.append(extra)
        }
        return base
    }

    private var slashMatches: [SlashCommandItem] {
        let text = currentReplyText
        guard slashDismissedText != text, let q = SlashCommandItem.query(in: text) else { return [] }
        return SlashCommandItem.filter(slashCatalog, query: q)
    }

    private func applySlashCommand(_ item: SlashCommandItem) {
        slashDismissedText = nil
        slashIndex = 0
        if item.name == "terminal" {
            replyTextBinding.wrappedValue = ""
            if store.sessionView(for: thread.id)?.offersTerminal != false {
                store.setChatThreadViewMode(.terminal, for: thread.id)
            } else if !store.isBottomTerminalOpen {
                store.toggleBottomTerminal()
            }
            return
        }
        if item.name == "ship" {
            replyTextBinding.wrappedValue = ""
            Task { await store.openChatShipSheet(threadId: thread.id) }
            return
        }
        if item.opensInTerminal {
            replyTextBinding.wrappedValue = "/\(item.name)"
            store.sendChatMessage(threadId: thread.id)
            return
        }
        replyTextBinding.wrappedValue = "/\(item.name)" + (item.insertsSpace ? " " : "")
        replyFocused = true
    }

    private func handleChatSubmit(question: ChatSecrets.Question?) {
        if !slashMatches.isEmpty {
            let safe = max(0, min(slashIndex, slashMatches.count - 1))
            applySlashCommand(slashMatches[safe])
            return
        }
        let trimmed = currentReplyText.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        if trimmed == "/terminal" {
            applySlashCommand(SlashCommandItem(name: "terminal", description: "", kind: .workspace, opensInTerminal: true))
            return
        }
        if trimmed == "/ship" {
            applySlashCommand(SlashCommandItem(name: "ship", description: "", kind: .workspace))
            return
        }
        if question == nil {
            store.sendChatMessage(threadId: thread.id)
        } else {
            savePasted()
        }
    }

    private func savePasted() {
        store.savePasted(in: thread.id)
        replyFocused = true
    }

    private var composerFooter: some View {
        let draft = store.chatReplyDrafts[thread.id] ?? ComposerDraft()
        let question = store.pastedQuestion(in: thread.id)
        return VStack(alignment: .leading, spacing: 8) {
            if let question {
                PastedSecretView(question: question, busy: draft.isSending, save: savePasted) {
                    store.sendPastedAnyway(in: thread.id)
                }
                .padding(.leading, 4)
            }
            if draft.isQueued {
                HStack {
                    Text("Queued").font(.callout).foregroundStyle(ToolrollPalette.muted)
                    Spacer()
                    Button("Cancel send") { store.chatReplyDrafts[thread.id]?.cancelQueue() }
                        .buttonStyle(KitButtonStyle(.ghost, compact: true))
                }
            } else if let queuedTerminalText = store.chats.queuedTerminalMessagesByThread[thread.id] {
                HStack(spacing: 8) {
                    Text("Queued")
                        .font(.callout.weight(.medium))
                        .foregroundStyle(ToolrollPalette.muted)
                    Text(queuedTerminalText)
                        .font(.callout)
                        .foregroundStyle(ToolrollPalette.muted)
                        .lineLimit(1)
                        .truncationMode(.tail)
                    Spacer(minLength: 0)
                }
            } else if let problem = draft.problem {
                Text(verbatim: "Not sent. \(problem)")
                    .font(.callout)
                    .foregroundStyle(ToolrollPalette.danger)
                    .fixedSize(horizontal: false, vertical: true)
                    .textSelection(.enabled)
            } else if draft.delivered {
                Text(store.activeProfile.isDemo ? "Demo reply recorded" : "Delivered")
                    .font(.callout).foregroundStyle(ToolrollPalette.muted)
            }

            if !currentAttachments.isEmpty {
                ComposerAttachmentStrip(attachments: currentAttachments) { removedId in
                    removeChatAttachment(removedId)
                }
            }

            if let queued = store.queuedChatSwitchByThread[thread.id], isRunning {
                HStack(spacing: 4) {
                    StatusGlyph(tone: .queued)
                    Text("Switching to \(store.agentName(for: queued.provider)) after this turn…")
                        .font(.system(size: 10.5, weight: .medium))
                        .foregroundStyle(ToolrollPalette.muted)
                        .lineLimit(1)
                }
                .padding(.horizontal, 4)
            }

            HStack(alignment: .bottom, spacing: 8) {
                ComposerAttachMenuButton(demoMode: store.activeProfile.isDemo, compact: true) { incoming in
                    addChatAttachments(incoming, to: store.chats)
                }

                TextField(
                    "Message \(thread.agentName) in \(thread.projectName)…",
                    text: replyTextBinding,
                    axis: .vertical
                )
                .textFieldStyle(.plain)
                .font(.system(size: 13))
                .foregroundStyle(ToolrollPalette.ink)
                .lineLimit(1...4)
                .focused($replyFocused)
                .onChange(of: paneFocused) { _, focused in
                    replyFocused = focused == true && store.chatMode(for: thread.id) == .chat
                }
                .draftHistory(store: store, thread: "chat:" + thread.id, focused: replyFocused, draft: Binding(
                    get: { store.chatReplyDrafts[thread.id] ?? ComposerDraft() },
                    set: { store.chatReplyDrafts[thread.id] = $0 }
                ))
                .markingKey(question?.mark)
                .onChange(of: draft.text) { _, next in
                    slashIndex = 0
                    if next != slashDismissedText { slashDismissedText = nil }
                }
                .onKeyPress(.downArrow) {
                    guard !slashMatches.isEmpty else { return .ignored }
                    slashIndex = (slashIndex + 1) % slashMatches.count
                    return .handled
                }
                .onKeyPress(.upArrow) {
                    guard !slashMatches.isEmpty else { return .ignored }
                    slashIndex = (slashIndex - 1 + slashMatches.count) % slashMatches.count
                    return .handled
                }
                .onKeyPress(.tab) {
                    guard !slashMatches.isEmpty else { return .ignored }
                    let safe = max(0, min(slashIndex, slashMatches.count - 1))
                    applySlashCommand(slashMatches[safe])
                    return .handled
                }
                .onSubmit { handleChatSubmit(question: question) }
                .onKeyPress(.escape) {
                    if !slashMatches.isEmpty {
                        slashDismissedText = draft.text
                        return .handled
                    }
                    guard question != nil else { return .ignored }
                    store.secrets(in: thread.id).dismiss()
                    return .handled
                }
                .disabled(draft.isSending)
                .frame(minWidth: 120, minHeight: 28)
                .padding(.vertical, 3)

                Button {
                    switcherTab = store.queuedChatSwitchByThread[thread.id]?.provider ?? thread.pickerChoice
                    isHarnessSwitcherOpen.toggle()
                } label: {
                    HStack(spacing: 4) {
                        ProviderBrandGlyph(provider: thread.pickerChoice.id, size: 18)
                        if thread.guardrails == nil || chatSize.width >= 560 {
                            Text(store.directChatModelLabel(provider: thread.pickerChoice, modelId: thread.modelId))
                                .font(.system(size: 11, weight: .medium))
                                .foregroundStyle(ToolrollPalette.muted)
                                .lineLimit(1)
                                .truncationMode(.middle)
                                .frame(maxWidth: 130)
                        }
                        Image(systemName: "chevron.down")
                            .font(.system(size: 8, weight: .semibold))
                            .foregroundStyle(ToolrollPalette.muted)
                    }
                    .padding(.horizontal, 7)
                    .frame(height: 28)
                    .contentShape(Capsule())
                }
                .buttonStyle(.plain)
                .fixedSize()
                .accessibilityLabel(store.directChatModelLabel(provider: thread.pickerChoice, modelId: thread.modelId))
                .popover(isPresented: $isHarnessSwitcherOpen, attachmentAnchor: .rect(.bounds), arrowEdge: .bottom) {
                    inChatHarnessSwitcherPopover
                }

                if isRunning {
                    Button {
                        guard canStopFromKeyboard(), !isHarnessSwitcherOpen, !isUsagePopoverOpen, !isPosturePopoverOpen else { return }
                        store.stopChatThread(threadId: thread.id)
                    } label: {
                        Image(systemName: "stop.fill")
                            .font(.system(size: 10, weight: .semibold))
                            .frame(width: 28, height: 28)
                            .foregroundStyle(ToolrollPalette.ink)
                            .background(ToolrollPalette.raised, in: Circle())
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel("Stop")
                    .help("Stop")
                    .keyboardShortcut(store.ownsEscape(shelfPane) && !shelfPane.capturesEscape && paneFocused != false && store.chatMode(for: thread.id) != .terminal ? .cancelAction : nil)
                }

                if !draft.isQueued {
                    Button {
                        store.sendChatMessage(threadId: thread.id)
                    } label: {
                        Group {
                            if draft.isSending {
                                ProgressView().controlSize(.mini)
                            } else if draft.problem != nil {
                                Text("Retry")
                                    .font(.system(size: 11.5, weight: .semibold))
                                    .padding(.horizontal, 10)
                                    .frame(height: 28)
                            } else {
                                Image(systemName: "arrow.up")
                                    .font(.system(size: 12, weight: .bold))
                                    .frame(width: 28, height: 28)
                            }
                        }
                        .foregroundStyle(draft.isEmpty || draft.isSending || question != nil ? ToolrollPalette.muted : ToolrollPalette.onTint)
                        .background(
                            draft.isEmpty || draft.isSending || question != nil ? ToolrollPalette.raised : ToolrollPalette.tint,
                            in: Capsule()
                        )
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel(draft.isSending ? "Sending…" : isRunning ? "Send after turn" : draft.problem == nil ? "Send" : "Retry")
                    .help(isRunning ? "Send after turn" : "Send")
                    .disabled(draft.isEmpty || draft.isSending || question != nil)
                }
            }
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 8)
        .background {
            let corner = currentAttachments.isEmpty && question == nil ? DesignTokens.radiusComposer : DesignTokens.radiusXl
            ZStack {
                RoundedRectangle(cornerRadius: corner, style: .continuous)
                    .fill(.ultraThinMaterial)
                RoundedRectangle(cornerRadius: corner, style: .continuous)
                    .fill(ToolrollPalette.field.opacity(0.72))
            }
        }
        .overlay(
            RoundedRectangle(cornerRadius: currentAttachments.isEmpty && question == nil ? DesignTokens.radiusComposer : DesignTokens.radiusXl, style: .continuous)
                .strokeBorder(isComposerDropTargeted ? ToolrollPalette.live : Color.primary.opacity(0.12), lineWidth: isComposerDropTargeted ? 1.5 : 0.75)
        )
        .shadow(color: Color.black.opacity(0.24), radius: 18, x: 0, y: 6)
        .onComposerPaste(isActive: !store.activeProfile.isDemo && replyFocused) { incoming in
            addChatAttachments(incoming, to: store.chats)
        }
        .onDrop(of: store.activeProfile.isDemo ? [] : ComposerDropHelper.acceptedTypes, isTargeted: $isComposerDropTargeted) { providers in
            let chats = store.chats
            return ComposerDropHelper.handleDrop(providers: providers) { incoming in
                addChatAttachments(incoming, to: chats)
            }
        }
        .padding(.bottom, 16)
        .padding(.top, 4)
        .pageColumn()
    }

    private var inChatHarnessSwitcherPopover: some View {
        let offer = store.agentsRead.chatOffer(for: switcherTab)
        let candidates = store.directChatModels(for: switcherTab)
        let activeModels = offer?.selectableModels(candidates) ?? candidates
        let selectedModelId = (thread.pickerChoice == switcherTab) ? thread.modelId : (activeModels.first?.modelId ?? switcherTab.defaultModelId)
        let activeEfforts = offer?.ready == false ? [] : store.directChatAvailableEfforts(provider: switcherTab, modelId: selectedModelId)
        let activeEffort = (thread.pickerChoice == switcherTab) ? (thread.effort ?? store.defaultChatEffort) : store.defaultChatEffort

        let query = switcherSearch.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        let filteredModels = query.isEmpty ? activeModels : activeModels.filter {
            $0.label.lowercased().contains(query) || $0.modelId.lowercased().contains(query)
        }

        return VStack(alignment: .leading, spacing: 10) {
            Picker("Agent", selection: $switcherTab) {
                ForEach(store.agentsRead.chatOffers) { offer in
                    ModelMenuLabel(provider: offer.provider.id, title: offer.title).tag(offer.provider)
                }
            }
            .pickerStyle(.menu)
            .onChange(of: switcherTab) { _, _ in switcherSearch = "" }

            if activeModels.count > 8 {
                HStack(spacing: 6) {
                    Image(systemName: "magnifyingglass")
                        .font(.system(size: 10.5))
                        .foregroundStyle(ToolrollPalette.muted)
                    TextField("Filter models…", text: $switcherSearch)
                        .textFieldStyle(.plain)
                        .font(.system(size: 12))
                        .foregroundStyle(ToolrollPalette.ink)
                    if !switcherSearch.isEmpty {
                        Button { switcherSearch = "" } label: {
                            Image(systemName: "xmark.circle.fill")
                                .font(.system(size: 11))
                                .foregroundStyle(ToolrollPalette.muted)
                        }
                        .buttonStyle(.plain)
                    }
                }
                .padding(.horizontal, 8)
                .frame(height: 28)
                .background(ToolrollPalette.field, in: RoundedRectangle(cornerRadius: DesignTokens.radiusSm, style: .continuous))
            }

            if !store.activeProfile.isDemo {
                if let offer, !offer.ready, let reason = offer.reason {
                    Text(reason)
                        .font(.callout)
                        .foregroundStyle(ToolrollPalette.muted)
                        .fixedSize(horizontal: false, vertical: true)
                }
                Button(offer?.ready == false || activeModels.isEmpty ? "Set up agent…" : "Manage agents…") {
                    isHarnessSwitcherOpen = false
                    store.showSettings(.agents)
                }
            }

            if isRunning {
                Text("The new agent takes over after this turn.")
                    .font(.system(size: 10.5))
                    .foregroundStyle(ToolrollPalette.muted)
                    .fixedSize(horizontal: false, vertical: true)
            }

            ScrollView {
                VStack(spacing: 2) {
                    ForEach(filteredModels) { option in
                        let isCurrent = thread.pickerChoice == switcherTab && thread.modelId == option.modelId
                        Button {
                            store.updateChatThreadModel(
                                threadId: thread.id,
                                provider: switcherTab,
                                modelId: option.modelId,
                                effort: option.defaultEffort ?? activeEffort
                            )
                            isHarnessSwitcherOpen = false
                        } label: {
                            HStack(spacing: 8) {
                                ProviderBrandGlyph(provider: switcherTab.id, size: 20)
                                Text(option.label)
                                    .font(.system(size: 12, weight: isCurrent ? .semibold : .regular))
                                    .foregroundStyle(ToolrollPalette.ink)
                                    .lineLimit(1)
                                    .truncationMode(.middle)
                                Spacer(minLength: 8)
                                if let ctx = option.contextWindow, ctx > 0 {
                                    Text(DirectChatEffortDisplay.formatTokens(ctx))
                                        .font(.system(size: 10))
                                        .foregroundStyle(ToolrollPalette.muted)
                                }
                                if isCurrent {
                                    Image(systemName: "checkmark")
                                        .accessibilityHidden(true)
                                        .font(.system(size: 10, weight: .semibold))
                                        .foregroundStyle(ToolrollPalette.success)
                                }
                            }
                            .padding(.horizontal, 9)
                            .padding(.vertical, 6)
                            .frame(maxWidth: .infinity, alignment: .leading)
                            .toolrollHoverSurface(cornerRadius: 6, isSelected: isCurrent)
                        }
                        .buttonStyle(.plain)
                        .accessibilityAddTraits(isCurrent ? .isSelected : [])
                    }
                    if !activeModels.isEmpty && filteredModels.isEmpty {
                        Text("No matching models")
                            .font(.system(size: 11.5))
                            .foregroundStyle(ToolrollPalette.muted)
                            .padding(.vertical, 8)
                    }
                }
            }
            .frame(maxHeight: 280)

            if !activeEfforts.isEmpty {
                HairlineDivider()
                HStack(spacing: 5) {
                    Text("Effort")
                        .font(.system(size: 10.5, weight: .medium))
                        .foregroundStyle(ToolrollPalette.muted)
                    Spacer()
                    ForEach(activeEfforts, id: \.self) { level in
                        let selected = activeEffort == level
                        Button {
                            store.updateChatThreadModel(
                                threadId: thread.id,
                                provider: switcherTab,
                                modelId: selectedModelId,
                                effort: level
                            )
                            isHarnessSwitcherOpen = false
                        } label: {
                            Text(level)
                                .font(.system(size: 10.5, weight: selected ? .semibold : .regular))
                                .foregroundStyle(selected ? ToolrollPalette.ink : ToolrollPalette.muted)
                                .padding(.horizontal, 7)
                                .padding(.vertical, 3)
                                .background(
                                    Capsule().fill(selected ? ToolrollPalette.raised : ToolrollPalette.field)
                                )
                        }
                        .buttonStyle(.plain)
                    }
                }
            }
        }
        .padding(12)
        .frame(width: 320)
        .background(ToolrollPalette.paper)
    }
}

private struct DirectChatArtifactCard: View {
    @Bindable var store: WorkbenchStore
    let artifact: DirectChatArtifact
    let label: String
    let onOpen: () -> Void

    @State private var loadedImage: NSImage? = nil
    @State private var loadFailed: Bool = false
    @State private var reloadTick: Int = 0

    var body: some View {
        VStack(alignment: .leading, spacing: 5) {
            if loadFailed {
                VStack(spacing: 6) {
                    Image(systemName: "photo")
                        .font(.system(size: 18))
                        .foregroundStyle(ToolrollPalette.muted)
                        .accessibilityHidden(true)
                    Text("Couldn't load image")
                        .font(.system(size: 10.5))
                        .foregroundStyle(ToolrollPalette.muted)
                    Button("Retry") {
                        loadFailed = false
                        reloadTick &+= 1
                    }
                    .buttonStyle(KitButtonStyle(.ghost, compact: true))
                }
                .frame(width: 156, height: 102)
                .background(ToolrollPalette.raised, in: RoundedRectangle(cornerRadius: DesignTokens.radiusMd, style: .continuous))
            } else {
                Button(action: onOpen) {
                    ZStack {
                        RoundedRectangle(cornerRadius: DesignTokens.radiusMd, style: .continuous)
                            .fill(ToolrollPalette.codeBg)
                        if let img = loadedImage {
                            Image(nsImage: img)
                                .resizable()
                                .aspectRatio(contentMode: .fill)
                                .frame(width: 156, height: 102)
                                .clipped()
                        } else if artifact.isImage {
                            ProgressView().controlSize(.small)
                        } else {
                            Image(systemName: "doc.text")
                                .font(.system(size: 22))
                                .foregroundStyle(ToolrollPalette.muted)
                        }
                    }
                    .frame(width: 156, height: 102)
                    .clipShape(RoundedRectangle(cornerRadius: DesignTokens.radiusMd, style: .continuous))
                }
                .buttonStyle(.plain)
                .accessibilityLabel("Open \(label)")
            }

            Text(label)
                .font(.system(size: 10.5, weight: .medium))
                .foregroundStyle(ToolrollPalette.ink)
                .lineLimit(1)
                .truncationMode(.middle)
                .frame(width: 156, alignment: .leading)
        }
        .task(id: "\(artifact.url)|\(reloadTick)") {
            loadedImage = nil
            guard artifact.isImage else { return }
            loadFailed = false
            let data = await store.loadDirectChatArtifactData(for: artifact)
            guard !Task.isCancelled else { return }
            if let data, let img = NSImage(data: data) {
                loadedImage = img
            } else {
                loadFailed = true
            }
        }
    }
}

private struct DirectChatArtifactLightbox: View {
    @Bindable var store: WorkbenchStore
    let artifacts: [DirectChatArtifact]
    @Environment(\.dismiss) private var dismiss
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    @State private var currentIndex: Int
    @State private var loadedImages: [String: NSImage] = [:]
    @State private var failedURLs: Set<String> = []
    @FocusState private var galleryFocused: Bool

    init(store: WorkbenchStore, artifacts: [DirectChatArtifact], initialIndex: Int) {
        self.store = store
        self.artifacts = artifacts
        let clamped = max(0, min(initialIndex, max(0, artifacts.count - 1)))
        self._currentIndex = State(initialValue: clamped)
    }

    private var currentArtifact: DirectChatArtifact? {
        guard artifacts.indices.contains(currentIndex) else { return nil }
        return artifacts[currentIndex]
    }

    private var canGoPrevious: Bool { currentIndex > 0 }
    private var canGoNext: Bool { currentIndex + 1 < artifacts.count }

    private func labelFor(_ artifact: DirectChatArtifact, index: Int) -> String {
        if artifact.filename.hasPrefix("tool-capture-") {
            return "Screenshot \(index + 1)"
        }
        return artifact.filename
    }

    private func step(_ delta: Int) {
        let next = currentIndex + delta
        guard artifacts.indices.contains(next) else { return }
        withAnimation(reduceMotion ? nil : WorkspaceThemeEngine.shared.snappyAnimation) {
            currentIndex = next
        }
    }

    private func loadImage(for artifact: DirectChatArtifact, force: Bool = false) async {
        guard artifact.isImage else { return }
        if !force, loadedImages[artifact.url] != nil || failedURLs.contains(artifact.url) { return }
        failedURLs.remove(artifact.url)
        let data = await store.loadDirectChatArtifactData(for: artifact)
        guard !Task.isCancelled else { return }
        if let data, let img = NSImage(data: data) {
            loadedImages[artifact.url] = img
        } else {
            failedURLs.insert(artifact.url)
        }
    }

    var body: some View {
        VStack(spacing: 0) {
            HStack(spacing: 10) {
                if let artifact = currentArtifact {
                    VStack(alignment: .leading, spacing: 2) {
                        HStack(spacing: 8) {
                            Text(labelFor(artifact, index: currentIndex))
                                .font(.system(size: 13, weight: .semibold))
                                .foregroundStyle(ToolrollPalette.ink)
                            if artifacts.count > 1 {
                                Text("\(currentIndex + 1) / \(artifacts.count)")
                                    .font(.system(size: 11, weight: .medium))
                                    .foregroundStyle(ToolrollPalette.muted)
                                    .padding(.horizontal, 6)
                                    .padding(.vertical, 2)
                                    .background(ToolrollPalette.ground, in: Capsule())
                            }
                        }
                        if let src = artifact.sourcePath, !src.isEmpty {
                            Text(src)
                                .font(.system(size: 11, design: .monospaced))
                                .foregroundStyle(ToolrollPalette.muted)
                        }
                    }
                }

                Spacer()

                if artifacts.count > 1 {
                    HStack(spacing: 4) {
                        Button { step(-1) } label: {
                            Image(systemName: "chevron.left")
                                .font(.system(size: 11, weight: .semibold))
                                .frame(width: 26, height: 24)
                        }
                        .buttonStyle(KitButtonStyle(.ghost, compact: true))
                        .disabled(!canGoPrevious)
                        .accessibilityLabel("Previous image")
                        .help("Previous image (←)")

                        Button { step(1) } label: {
                            Image(systemName: "chevron.right")
                                .font(.system(size: 11, weight: .semibold))
                                .frame(width: 26, height: 24)
                        }
                        .buttonStyle(KitButtonStyle(.ghost, compact: true))
                        .disabled(!canGoNext)
                        .accessibilityLabel("Next image")
                        .help("Next image (→)")
                    }
                }

                Button("Close") { dismiss() }
                    .buttonStyle(KitButtonStyle(.ghost, compact: true))
            }
            .padding(.horizontal, 16)
            .padding(.vertical, 12)
            .background(ToolrollPalette.raised)

            HairlineDivider()

            ZStack {
                ToolrollPalette.ground
                if let artifact = currentArtifact, let img = loadedImages[artifact.url] {
                    Image(nsImage: img)
                        .resizable()
                        .aspectRatio(contentMode: .fit)
                        .padding(.horizontal, artifacts.count > 1 ? 56 : 20)
                        .padding(.vertical, 18)
                        .id(artifact.id)
                } else if let artifact = currentArtifact, !artifact.isImage {
                    ContentUnavailableView("No preview available", systemImage: "doc")
                } else if let artifact = currentArtifact, failedURLs.contains(artifact.url) {
                    ContentUnavailableView {
                        Label("Couldn't load image", systemImage: "photo")
                    } actions: {
                        Button("Retry") {
                            Task { await loadImage(for: artifact, force: true) }
                        }
                    }
                } else {
                    ProgressView()
                }

                if artifacts.count > 1 {
                    HStack {
                        galleryEdgeArrow(systemName: "chevron.left", enabled: canGoPrevious) {
                            step(-1)
                        }
                        Spacer()
                        galleryEdgeArrow(systemName: "chevron.right", enabled: canGoNext) {
                            step(1)
                        }
                    }
                    .padding(.horizontal, 12)
                }
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity)

            if artifacts.count > 1 {
                HairlineDivider()
                ScrollViewReader { proxy in
                    ScrollView(.horizontal, showsIndicators: false) {
                        HStack(spacing: 8) {
                            ForEach(Array(artifacts.enumerated()), id: \.element.id) { idx, item in
                                let selected = idx == currentIndex
                                Button {
                                    withAnimation(reduceMotion ? nil : WorkspaceThemeEngine.shared.snappyAnimation) {
                                        currentIndex = idx
                                    }
                                } label: {
                                    ZStack {
                                        RoundedRectangle(cornerRadius: 6, style: .continuous)
                                            .fill(ToolrollPalette.codeBg)
                                        if let thumb = loadedImages[item.url] {
                                            Image(nsImage: thumb)
                                                .resizable()
                                                .aspectRatio(contentMode: .fill)
                                                .frame(width: 72, height: 48)
                                                .clipped()
                                        } else if !item.isImage || failedURLs.contains(item.url) {
                                            Image(systemName: "photo")
                                                .font(.system(size: 13))
                                                .foregroundStyle(ToolrollPalette.muted)
                                        } else {
                                            ProgressView().controlSize(.mini)
                                        }
                                    }
                                    .frame(width: 72, height: 48)
                                    .clipShape(RoundedRectangle(cornerRadius: 6, style: .continuous))
                                    .overlay(
                                        RoundedRectangle(cornerRadius: 6, style: .continuous)
                                            .strokeBorder(
                                                selected ? ToolrollPalette.tint : Color.clear,
                                                lineWidth: selected ? 2 : 0
                                            )
                                    )
                                    .opacity(selected ? 1.0 : 0.68)
                                }
                                .buttonStyle(.plain)
                                .accessibilityLabel(labelFor(item, index: idx))
                                .accessibilityAddTraits(selected ? .isSelected : [])
                                .id(idx)
                                .task(id: item.url) {
                                    await loadImage(for: item)
                                }
                            }
                        }
                        .padding(.horizontal, 16)
                        .padding(.vertical, 10)
                    }
                    .background(ToolrollPalette.raised)
                    .onChange(of: currentIndex) { _, newIdx in
                        withAnimation(reduceMotion ? nil : WorkspaceThemeEngine.shared.snappyAnimation) {
                            proxy.scrollTo(newIdx, anchor: .center)
                        }
                    }
                }
            }
        }
        .frame(width: 900, height: 640)
        .focusable()
        .focused($galleryFocused)
        .focusEffectDisabled()
        .onAppear {
            galleryFocused = true
        }
        .onKeyPress(.leftArrow) {
            if canGoPrevious { step(-1); return .handled }
            return .ignored
        }
        .onKeyPress(.rightArrow) {
            if canGoNext { step(1); return .handled }
            return .ignored
        }
        .onKeyPress(.escape) {
            dismiss()
            return .handled
        }
        .task(id: currentIndex) {
            if let cur = currentArtifact {
                await loadImage(for: cur)
            }
            if currentIndex + 1 < artifacts.count {
                await loadImage(for: artifacts[currentIndex + 1])
            }
            if currentIndex - 1 >= 0 {
                await loadImage(for: artifacts[currentIndex - 1])
            }
        }
    }

    private func galleryEdgeArrow(systemName: String, enabled: Bool, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            Image(systemName: systemName)
                .font(.system(size: 14, weight: .semibold))
                .foregroundStyle(enabled ? ToolrollPalette.ink : ToolrollPalette.muted.opacity(0.3))
                .frame(width: 34, height: 34)
                .contentShape(Circle())
        }
        .buttonStyle(.plain)
        .toolrollGlassCapsule(interactive: enabled)
        .disabled(!enabled)
        .accessibilityLabel(systemName == "chevron.left" ? "Previous image" : "Next image")
    }
}

extension AgentChatToolEvent {
    static func liveStepHeadline(tool: AgentChatToolEvent?) -> String {
        guard let tool else { return "Thinking…" }
        if tool.name.lowercased() == "workspace" {
            return tool.detail.isEmpty ? "Preparing a project copy…" : tool.detail
        }
        let verb: String
        switch tool.name.lowercased() {
        case "read": verb = "Reading"
        case "edit": verb = "Editing"
        case "write": verb = "Writing"
        case "bash", "shell", "run": verb = "Running"
        case "grep", "search": verb = "Searching"
        case "glob", "browse": verb = "Browsing"
        default: verb = tool.name
        }
        return tool.detail.isEmpty ? "\(verb)…" : "\(verb) \(tool.detail)"
    }
}

@MainActor
@Observable
private final class ChatScrollObserver {
    @ObservationIgnored var last: DirectChatViewport?
    var scrolling = false
}

private struct ChatScrollProbe: NSViewRepresentable {
    let observer: ChatScrollObserver

    final class Probe: NSView {
        weak var observer: ChatScrollObserver?

        override func viewDidMoveToWindow() {
            super.viewDidMoveToWindow()
            let center = NotificationCenter.default
            center.removeObserver(self, name: NSScrollView.willStartLiveScrollNotification, object: nil)
            center.removeObserver(self, name: NSScrollView.didEndLiveScrollNotification, object: nil)
            observer?.scrolling = false
            guard window != nil, let scroll = enclosingScrollView else { return }
            center.addObserver(self, selector: #selector(started), name: NSScrollView.willStartLiveScrollNotification, object: scroll)
            center.addObserver(self, selector: #selector(ended), name: NSScrollView.didEndLiveScrollNotification, object: scroll)
        }

        @objc private func started(_ notification: Notification) { observer?.scrolling = true }
        @objc private func ended(_ notification: Notification) { observer?.scrolling = false }
        override func hitTest(_ point: NSPoint) -> NSView? { nil }
    }

    func makeNSView(context: Context) -> Probe {
        let probe = Probe()
        probe.observer = observer
        return probe
    }

    func updateNSView(_ nsView: Probe, context: Context) {}
}
