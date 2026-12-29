import AppKit
import SwiftUI
import ToolrollCore
import ToolrollSharedUI
import enum ToolrollShared.DirectSecretFailure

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

    @State private var isComposerDropTargeted: Bool = false
    @State private var expandedToolMessageIds: Set<String> = []
    @State private var selectedDiffFileFilter: String? = nil
    @State private var quoteOld = false
    @State private var diffSelectionFile: String? = nil
    @State private var diffSelectionStart: Int? = nil
    @State private var diffSelectionEnd: Int? = nil
    @State private var selectionPatch: String?
    @State private var diffCommentDraft: String = ""
    @State private var isDiffBatchExpanded: Bool = false
    @State private var chatSize: CGSize = .zero
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var isPosturePopoverOpen: Bool = false
    @State private var isUsagePopoverOpen: Bool = false
    @State private var isHarnessSwitcherOpen: Bool = false
    @State private var switcherTab: AgentChatProvider = .claude
    @State private var lightboxSelection: DirectChatGallerySelection? = nil
    @State private var localAttachmentPreview: ([ParsedMessageAttachment], Int)? = nil
    @State private var isLocalLightboxOpen = false
    @FocusState private var replyFocused: Bool
    @State private var pages = CanvasPageSession()
    @Namespace private var pageTransition
    @State private var atEnd = false

    var paneFocused: Bool? = nil
    @State private var splitShelf = MacShelfPane()
    private var shelfPane: MacShelfPane { paneFocused == nil || store.selectedChatThreadId == thread.id ? store.primaryShelf : splitShelf }

    public init(store: WorkbenchStore, thread: AgentChatThread, paneFocused: Bool? = nil) {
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

    private var parsedDiffFiles: [ParsedUnifiedDiffFile] {
        let all = DiffReviewEngine.parseUnifiedDiff(selectionPatch ?? activeScopedDiff.diffText)
        guard let targetFile = selectedDiffFileFilter else { return all }
        let matched = all.filter { $0.path == targetFile }
        return matched.isEmpty ? all : matched
    }

    private var queuedReviewComments: [InlineDiffComment] {
        store.chats.pendingChatReviewComments[thread.id] ?? []
    }

    private func chatSelectionRange(for filePath: String) -> ClosedRange<Int>? {
        guard diffSelectionFile == filePath, let start = diffSelectionStart else { return nil }
        let end = diffSelectionEnd ?? start
        return min(start, end)...max(start, end)
    }

    private func handleChatDiffLineClick(filePath: String, line: Int, old: Bool) {
        if old != quoteOld { clearChatDiffSelection(); quoteOld = old }
        let shiftHeld = NSEvent.modifierFlags.contains(.shift)
        if shiftHeld, diffSelectionFile == filePath, let anchor = diffSelectionStart {
            diffSelectionEnd = (line == anchor) ? nil : line
            return
        }
        if diffSelectionFile == filePath && diffSelectionStart == line && diffSelectionEnd == nil {
            clearChatDiffSelection()
        } else {
            selectionPatch = selectionPatch ?? activeScopedDiff.diffText
            diffSelectionFile = filePath
            diffSelectionStart = line
            diffSelectionEnd = nil
            diffCommentDraft = ""
        }
    }

    private func clearChatDiffSelection() {
        selectionPatch = nil
        diffSelectionFile = nil
        diffSelectionStart = nil
        diffSelectionEnd = nil
        diffCommentDraft = ""
    }

    public var body: some View {
        VStack(spacing: 0) {
            workspaceStatusStrip

            if let notice = store.notice {
                HStack(alignment: .top, spacing: 8) {
                    Text(notice.message)
                        .font(.system(size: 12))
                        .foregroundStyle(notice.kind == .refusal ? ToolrollPalette.danger : ToolrollPalette.ink)
                        .textSelection(.enabled)
                        .fixedSize(horizontal: false, vertical: true)
                    NoticeActionButton(store: store, notice: notice)
                    Spacer(minLength: 0)
                    Button { store.notice = nil } label: {
                        Image(systemName: "xmark")
                            .foregroundStyle(ToolrollPalette.muted)
                            .frame(width: 24, height: 24)
                            .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .help("Dismiss")
                    .accessibilityLabel("Dismiss notice")
                }
                .padding(.horizontal, 20)
                .padding(.vertical, 8)
                .workspaceStrip(ToolrollPalette.raised)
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

            if store.isChatDiffDrawerOpen && (!gitDiff.isEmpty || !activeScopedDiff.isEmpty || !queuedReviewComments.isEmpty || selectionPatch != nil) {
                diffPreviewDrawer
                HairlineDivider()
            }

            let mode = store.chatMode(for: thread.id)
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
                            withAnimation(WorkspaceThemeEngine.shared.snappyAnimation) {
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
            if !thread.id.hasPrefix("pending-") {
                Task { await store.refreshDirectChatDetail(threadId: thread.id) }
            }
        }
        .sheet(item: $lightboxSelection) { selection in
            DirectChatArtifactLightbox(
                store: store,
                artifacts: selection.artifacts,
                initialIndex: selection.initialIndex
            )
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
        VStack(spacing: 0) {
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
                        Color.clear
                            .frame(height: 1)
                            .onGeometryChange(for: Bool.self) { anchor in
                                guard let viewport = anchor.bounds(of: .scrollView) else { return false }
                                return viewport.maxY >= 0 && viewport.minY <= 1
                            } action: { atEnd = $0 }
                            .onDisappear { atEnd = false }
                            .id("chat-bottom-anchor")
                    }
                    .padding(.horizontal, 24)
                    .padding(.top, 18)
                    .padding(.bottom, 20)
                    .frame(maxWidth: 820, alignment: .leading)
                    .frame(maxWidth: .infinity, alignment: .center)
                }
                .background(ToolrollPalette.codeBg)
                .onChange(of: pages.list) { _, _ in
                    if atEnd { proxy.scrollTo("chat-bottom-anchor", anchor: .bottom) }
                }
                .onChange(of: thread.messages.count) { _, _ in
                    withAnimation(.easeOut(duration: 0.15)) {
                        proxy.scrollTo("chat-bottom-anchor", anchor: .bottom)
                    }
                }
                .onChange(of: thread.messages.last?.text.count) { _, _ in
                    proxy.scrollTo("chat-bottom-anchor", anchor: .bottom)
                }
                .onChange(of: thread.messages.last?.secretCard?.id) { _, next in
                    if next != nil && atEnd { proxy.scrollTo("chat-bottom-anchor", anchor: .bottom) }
                }
            }

            if store.isWaitingToOpenDirectChatTerminal(thread.id) {
                HairlineDivider()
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
                .padding(.horizontal, 20)
                .padding(.vertical, 8)
                .background(ToolrollPalette.raised)
            }

            if let prompt = store.sessionView(for: thread.id)?.pendingPrompt {
                HairlineDivider()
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
                .padding(.horizontal, 20)
                .padding(.vertical, 9)
                .background(DesignTokens.surfaceQuestion)
            }

            ZStack {
                if let step = thread.pendingStep {
                    TurboStepCard(store: store, threadID: thread.id, step: step,
                                  count: thread.guardrails?.pending.count ?? 1)
                        .id("\(step.id)-\(step.digest)")
                        .transition(.opacity)
                }
            }
            .layoutPriority(1)
            .animation(reduceMotion || WorkspaceThemeEngine.shared.config.reducedMotion ? nil : .easeOut(duration: 0.15),
                       value: thread.pendingStep?.id)
            if store.chatMode(for: thread.id) != .terminal {
                MacLiveShelf(store: store, pane: shelfPane, decision: thread.pendingStep != nil).equatable()
                    .padding(.horizontal, 20).frame(maxWidth: 868)
            }
            composerFooter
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

    private func shipStatusBanner(_ ship: DirectChatShipSummary) -> some View {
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

    private var diffPreviewDrawer: some View {
        let shownDiff = activeScopedDiff
        let parsed = parsedDiffFiles
        return VStack(alignment: .leading, spacing: 8) {
            HStack(spacing: 8) {
                Text("Changed files (\(shownDiff.changedFiles.count))")
                    .font(.system(size: 11.5, weight: .semibold))
                    .foregroundStyle(ToolrollPalette.ink)

                HStack(spacing: 2) {
                    ForEach(DiffScopeMode.allCases, id: \.self) { mode in
                        let active = store.chatDiffScope == mode
                        Button {
                            clearChatDiffSelection()
                            selectedDiffFileFilter = nil
                            Task { await store.setChatDiffScope(mode, threadId: thread.id) }
                        } label: {
                            Text(mode.title)
                                .font(.system(size: 10.5, weight: active ? .semibold : .regular))
                                .foregroundStyle(active ? ToolrollPalette.ink : ToolrollPalette.muted)
                                .padding(.horizontal, 7)
                                .padding(.vertical, 2.5)
                                .background(active ? ToolrollPalette.ground : Color.clear, in: RoundedRectangle(cornerRadius: 4))
                        }
                        .buttonStyle(.plain)
                    }
                }
                .padding(2)
                .background(ToolrollPalette.raised, in: RoundedRectangle(cornerRadius: 6))

                Spacer()

                Button("Ship (⌘⏎)") {
                    Task { await store.openChatShipSheet(threadId: thread.id) }
                }
                .buttonStyle(KitButtonStyle(thread.pendingStep == nil ? .primary : .ghost, compact: true))
                .disabled(isRunning)
                Button("Refresh") {
                    Task {
                        await store.refreshDirectChatDetail(threadId: thread.id)
                        if store.chatDiffScope == .turn {
                            await store.setChatDiffScope(.turn, threadId: thread.id)
                        }
                    }
                }
                .buttonStyle(.plain)
                .font(.system(size: 11))
                .foregroundStyle(ToolrollPalette.muted)
                Button("Hide") { store.isChatDiffDrawerOpen = false }
                    .buttonStyle(.plain)
                    .font(.system(size: 11))
                    .foregroundStyle(ToolrollPalette.muted)
            }

            if !shownDiff.changedFiles.isEmpty {
                ScrollView(.horizontal, showsIndicators: false) {
                    HStack(spacing: 6) {
                        diffFilterChip(label: "All (\(shownDiff.changedFiles.count))", isSelected: selectedDiffFileFilter == nil) {
                            selectedDiffFileFilter = nil
                        }
                        ForEach(shownDiff.changedFiles.prefix(24), id: \.self) { file in
                            let queuedCount = queuedReviewComments.filter { $0.path == file }.count
                            let chipLabel = queuedCount > 0
                                ? "\((file as NSString).lastPathComponent) (\(queuedCount))"
                                : (file as NSString).lastPathComponent
                            diffFilterChip(
                                label: chipLabel,
                                isSelected: selectedDiffFileFilter == file
                            ) {
                                selectedDiffFileFilter = (selectedDiffFileFilter == file) ? nil : file
                            }
                            .help(file)
                        }
                    }
                }
            }

            if !parsed.isEmpty {
                ScrollView {
                    LazyVStack(alignment: .leading, spacing: 8) {
                        ForEach(parsed) { file in
                            VStack(alignment: .leading, spacing: 0) {
                                HStack(spacing: 6) {
                                    Text(file.path)
                                        .font(.system(size: 10.5, weight: .semibold, design: .monospaced))
                                        .foregroundStyle(ToolrollPalette.ink)
                                    if file.added > 0 {
                                        Text("+\(file.added)")
                                            .font(.system(size: 10))
                                            .foregroundStyle(ToolrollPalette.success)
                                    }
                                    if file.removed > 0 {
                                        Text("-\(file.removed)")
                                            .font(.system(size: 10))
                                            .foregroundStyle(ToolrollPalette.danger)
                                    }
                                    Spacer()
                                }
                                .padding(.horizontal, 8)
                                .padding(.vertical, 4)
                                .background(ToolrollPalette.raised)

                                ForEach(file.hunks) { hunk in
                                    Text(hunk.header)
                                        .font(.system(size: 10, design: .monospaced))
                                        .foregroundStyle(ToolrollPalette.live)
                                        .frame(maxWidth: .infinity, alignment: .leading)
                                        .padding(.horizontal, 8)
                                        .padding(.vertical, 2)
                                        .background(ToolrollPalette.live.opacity(0.06))

                                    ForEach(hunk.lines) { line in
                                        chatDiffLineRow(line: line, filePath: file.path, hunkLines: hunk.lines)
                                    }
                                }
                            }
                            .overlay(RoundedRectangle(cornerRadius: 5).strokeBorder(ToolrollPalette.line, lineWidth: 0.75))
                        }
                    }
                    .padding(6)
                }
                .frame(maxHeight: 280)
                .background(ToolrollPalette.raised, in: RoundedRectangle(cornerRadius: 7, style: .continuous))
            } else if !shownDiff.diffText.isEmpty {
                ScrollView {
                    LazyVStack(alignment: .leading, spacing: 1) {
                        ForEach(Array(shownDiff.diffText.components(separatedBy: "\n").enumerated()), id: \.offset) { _, line in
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
                .background(ToolrollPalette.raised, in: RoundedRectangle(cornerRadius: 7, style: .continuous))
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
    }

    private func chatDiffLineRow(line: DiffLine, filePath: String, hunkLines: [DiffLine]) -> some View {
        let targetLine = line.newLine ?? line.oldLine
        let activeRange = (line.isDeletion == quoteOld) ? chatSelectionRange(for: filePath) : nil
        let isSelected = targetLine.map { activeRange?.contains($0) ?? false } ?? false
        let isComposerAnchor = targetLine != nil && activeRange?.upperBound == targetLine
        let queuedAtLine = targetLine.map { ln in
            queuedReviewComments.filter {
                $0.path == filePath && $0.old == line.isDeletion && ($0.endLine ?? $0.line) == ln
                    && $0.scope == store.chatDiffScope && $0.patch == (selectionPatch ?? activeScopedDiff.diffText)
            }
        } ?? []
        let prefix = line.isAddition ? "+" : (line.isDeletion ? "-" : " ")
        let rowBg: Color = isSelected
            ? ToolrollPalette.live.opacity(0.16)
            : (line.isAddition
                ? ToolrollPalette.success.opacity(0.11)
                : (line.isDeletion ? ToolrollPalette.danger.opacity(0.11) : .clear))
        let fg: Color = line.isAddition
            ? ToolrollPalette.success
            : (line.isDeletion ? ToolrollPalette.danger : ToolrollPalette.ink.opacity(0.88))

        return VStack(alignment: .leading, spacing: 0) {
            HStack(spacing: 4) {
                if let ln = targetLine {
                    Button {
                        handleChatDiffLineClick(filePath: filePath, line: ln, old: line.isDeletion)
                    } label: {
                        Image(systemName: !queuedAtLine.isEmpty ? "text.bubble.fill" : "plus")
                            .font(.system(size: 8, weight: .bold))
                            .foregroundStyle(isSelected || !queuedAtLine.isEmpty ? ToolrollPalette.live : ToolrollPalette.muted)
                            .frame(width: 14, height: 14)
                    }
                    .buttonStyle(.plain)
                    .help("Comment on line \(ln) (Shift-click to select range)")
                } else {
                    Color.clear.frame(width: 14, height: 14)
                }

                Text(line.oldLine.map(String.init) ?? "")
                    .font(.system(size: 9.5))
                    .foregroundStyle(ToolrollPalette.secondary(0.7))
                    .frame(width: 26, alignment: .trailing)

                Text(line.newLine.map(String.init) ?? "")
                    .font(.system(size: 9.5))
                    .foregroundStyle(ToolrollPalette.secondary(0.7))
                    .frame(width: 26, alignment: .trailing)

                Text(prefix)
                    .font(.system(size: 10.5, weight: (line.isAddition || line.isDeletion) ? .bold : .regular))
                    .foregroundStyle(fg)
                    .frame(width: 10, alignment: .center)

                Text(line.text.isEmpty ? " " : line.text)
                    .font(.system(size: 10.5, design: .monospaced))
                    .foregroundStyle(fg)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .textSelection(.enabled)
            }
            .padding(.horizontal, 6)
            .padding(.vertical, 1)
            .background(rowBg)

            if isComposerAnchor, let range = activeRange {
                let quote = DiffReviewEngine.messageQuote(path: filePath, range: range, old: quoteOld, lines: hunkLines)
                if let quote {
                    Button("Quote in message") {
                        let draft = store.chatReplyDrafts[thread.id]?.text ?? ""
                        replyTextBinding.wrappedValue = draft.isEmpty ? quote : draft + "\n\n" + quote
                        replyFocused = true
                        clearChatDiffSelection()
                    }
                    .keyboardShortcut("'", modifiers: [.command])
                }
                if selectionPatch != activeScopedDiff.diffText {
                    Text("The diff changed. This comment will quote the earlier line.").font(.caption)
                } else if quote == nil {
                    Text("Choose lines in one section of the diff.").font(.caption)
                }
                let add = {
                    let note = diffCommentDraft.trimmingCharacters(in: .whitespacesAndNewlines)
                    guard let quote, !note.isEmpty else { return }
                    store.queueChatReviewComment(threadId: thread.id, comment: InlineDiffComment(
                        path: filePath, line: range.lowerBound, endLine: range.upperBound, snippet: quote,
                        text: note, old: quoteOld, scope: store.chatDiffScope, patch: selectionPatch))
                    clearChatDiffSelection()
                }
                let rangeLabel = range.lowerBound == range.upperBound ? "L\(range.lowerBound)" : "L\(range.lowerBound)-\(range.upperBound)"
                HStack(spacing: 6) {
                    Text(rangeLabel)
                        .font(.system(size: 10, weight: .semibold))
                        .foregroundStyle(ToolrollPalette.live)
                    TextField("Comment…", text: $diffCommentDraft)
                        .textFieldStyle(.plain)
                        .font(.system(size: 11))
                        .foregroundStyle(ToolrollPalette.ink)
                        .onSubmit(add)
                    Button("Add", action: add)
                    .buttonStyle(KitButtonStyle(thread.pendingStep == nil ? .primary : .ghost, compact: true))
                    .disabled(quote == nil || diffCommentDraft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                    Button("Cancel") {
                        clearChatDiffSelection()
                    }
                    .buttonStyle(.plain)
                    .font(.system(size: 10.5))
                    .foregroundStyle(ToolrollPalette.muted)
                }
                .padding(.horizontal, 10)
                .padding(.vertical, 5)
                .background(ToolrollPalette.raised)
            }

            ForEach(queuedAtLine) { item in
                HStack(spacing: 6) {
                    Text(item.text)
                        .font(.system(size: 11))
                        .foregroundStyle(ToolrollPalette.ink)
                    Spacer()
                    Button {
                        store.removeChatReviewComment(threadId: thread.id, id: item.id)
                    } label: {
                        Image(systemName: "xmark")
                            .font(.system(size: 9, weight: .semibold))
                            .foregroundStyle(ToolrollPalette.muted)
                    }
                    .buttonStyle(.plain)
                }
                .padding(.horizontal, 10)
                .padding(.vertical, 4)
                .background(ToolrollPalette.live.opacity(0.08))
            }
        }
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
                    withAnimation(reduceMotion ? nil : .easeInOut(duration: 0.14)) {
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
                .disabled(isRunning || !diffCommentDraft.isEmpty)
            }
        }
        .padding(.horizontal, 10)
        .padding(.vertical, 7)
    }

    private func diffFilterChip(label: String, isSelected: Bool, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            Text(label)
                .font(.system(size: 10.5, weight: isSelected ? .semibold : .regular))
                .foregroundStyle(isSelected ? ToolrollPalette.ink : ToolrollPalette.muted)
                .padding(.horizontal, 8)
                .padding(.vertical, 3)
        }
        .buttonStyle(.plain)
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
                    withAnimation(WorkspaceThemeEngine.shared.snappyAnimation) {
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
                            ToolrollKineticLoader(provider: thread.provider.rawValue, height: 11)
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
                KineticThinkingRow(provider: thread.provider.rawValue, label: msg.text.isEmpty ? "Thinking…" : "Writing reply…")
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
                .onSubmit { if question == nil { store.sendChatMessage(threadId: thread.id) } else { savePasted() } }
                .onKeyPress(.escape) {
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
                .popover(isPresented: $isHarnessSwitcherOpen, arrowEdge: .top) {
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
        .padding(.horizontal, 10)
        .padding(.vertical, 7)
        .background(ToolrollPalette.field, in: RoundedRectangle(cornerRadius: currentAttachments.isEmpty && question == nil ? DesignTokens.radiusComposer : DesignTokens.radiusXl, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: currentAttachments.isEmpty && question == nil ? DesignTokens.radiusComposer : DesignTokens.radiusXl, style: .continuous)
                .strokeBorder(isComposerDropTargeted ? ToolrollPalette.live : ToolrollPalette.line.opacity(0.45), lineWidth: isComposerDropTargeted ? 1.5 : 0.75)
        )
        .onComposerPaste(isActive: !store.activeProfile.isDemo && replyFocused) { incoming in
            addChatAttachments(incoming, to: store.chats)
        }
        .onDrop(of: store.activeProfile.isDemo ? [] : ComposerDropHelper.acceptedTypes, isTargeted: $isComposerDropTargeted) { providers in
            let chats = store.chats
            return ComposerDropHelper.handleDrop(providers: providers) { incoming in
                addChatAttachments(incoming, to: chats)
            }
        }
        .padding(.horizontal, 20)
        .padding(.bottom, 12)
        .padding(.top, 6)
        .frame(maxWidth: 868)
        .frame(maxWidth: .infinity)
    }

    private var inChatHarnessSwitcherPopover: some View {
        let offer = store.agentsRead.chatOffer(for: switcherTab)
        let candidates = store.directChatModels(for: switcherTab)
        let activeModels = offer?.selectableModels(candidates) ?? candidates
        let selectedModelId = (thread.pickerChoice == switcherTab) ? thread.modelId : (activeModels.first?.modelId ?? switcherTab.defaultModelId)
        let activeEfforts = offer?.ready == false ? [] : store.directChatAvailableEfforts(provider: switcherTab, modelId: selectedModelId)
        let activeEffort = (thread.pickerChoice == switcherTab) ? (thread.effort ?? store.defaultChatEffort) : store.defaultChatEffort

        return VStack(alignment: .leading, spacing: 10) {
            Picker("Agent", selection: $switcherTab) {
                ForEach(store.agentsRead.chatOffers) { offer in
                    ModelMenuLabel(provider: offer.provider.id, title: offer.title).tag(offer.provider)
                }
            }
            .pickerStyle(.menu)

            if !store.activeProfile.isDemo {
                Button("Add a provider…") {
                    isHarnessSwitcherOpen = false
                    store.addProvider()
                }
            }

            if let offer = store.agentsRead.chatOffer(for: switcherTab), let reason = offer.reason {
                Text(offer.fix.map { "\(reason) Run: \($0)" } ?? reason)
                    .font(.system(size: 10.5))
                    .foregroundStyle(ToolrollPalette.muted)
                    .textSelection(.enabled)
                    .fixedSize(horizontal: false, vertical: true)
            }

            if isRunning {
                Text("The new agent takes over after this turn.")
                    .font(.system(size: 10.5))
                    .foregroundStyle(ToolrollPalette.muted)
                    .fixedSize(horizontal: false, vertical: true)
            }

            VStack(spacing: 2) {
                ForEach(activeModels) { option in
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
                            Spacer(minLength: 8)
                            if let ctx = option.contextWindow, ctx > 0 {
                                Text(DirectChatEffortDisplay.formatTokens(ctx))
                                    .font(.system(size: 10))
                                    .foregroundStyle(ToolrollPalette.muted)
                            }
                            if isCurrent {
                                Image(systemName: "checkmark")
                                    .font(.system(size: 10, weight: .semibold))
                                    .foregroundStyle(ToolrollPalette.success)
                            }
                        }
                        .padding(.horizontal, 9)
                        .padding(.vertical, 6)
                        .background(
                            RoundedRectangle(cornerRadius: 6, style: .continuous)
                                .fill(isCurrent ? ToolrollPalette.raised : Color.clear)
                        )
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                }
            }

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
                                    Capsule().fill(selected ? ToolrollPalette.raised : ToolrollPalette.ground)
                                )
                                .overlay(
                                    Capsule().strokeBorder(selected ? ToolrollPalette.inputLine : ToolrollPalette.line, lineWidth: 1)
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

    var body: some View {
        Button(action: onOpen) {
            VStack(alignment: .leading, spacing: 5) {
                ZStack {
                    RoundedRectangle(cornerRadius: 8, style: .continuous)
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
                .clipShape(RoundedRectangle(cornerRadius: 8, style: .continuous))
                .overlay(RoundedRectangle(cornerRadius: 8, style: .continuous).strokeBorder(ToolrollPalette.line, lineWidth: 1))

                Text(label)
                    .font(.system(size: 10.5, weight: .medium))
                    .foregroundStyle(ToolrollPalette.ink)
                    .lineLimit(1)
                    .truncationMode(.middle)
                    .frame(width: 156, alignment: .leading)
            }
        }
        .buttonStyle(.plain)
        .task(id: artifact.url) {
            guard artifact.isImage else { return }
            if let data = await store.loadDirectChatArtifactData(for: artifact),
               let img = NSImage(data: data) {
                loadedImage = img
            }
        }
    }
}

private struct DirectChatArtifactLightbox: View {
    @Bindable var store: WorkbenchStore
    let artifacts: [DirectChatArtifact]
    @Environment(\.dismiss) private var dismiss

    @State private var currentIndex: Int
    @State private var loadedImages: [String: NSImage] = [:]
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
        withAnimation(.easeOut(duration: 0.14)) {
            currentIndex = next
        }
    }

    private func loadImage(for artifact: DirectChatArtifact) async {
        guard artifact.isImage, loadedImages[artifact.url] == nil else { return }
        if let data = await store.loadDirectChatArtifactData(for: artifact),
           let img = NSImage(data: data) {
            loadedImages[artifact.url] = img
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
                        .help("Previous image (←)")

                        Button { step(1) } label: {
                            Image(systemName: "chevron.right")
                                .font(.system(size: 11, weight: .semibold))
                                .frame(width: 26, height: 24)
                        }
                        .buttonStyle(KitButtonStyle(.ghost, compact: true))
                        .disabled(!canGoNext)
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
                                    withAnimation(.easeOut(duration: 0.14)) {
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
                                        } else {
                                            ProgressView().controlSize(.mini)
                                        }
                                    }
                                    .frame(width: 72, height: 48)
                                    .clipShape(RoundedRectangle(cornerRadius: 6, style: .continuous))
                                    .overlay(
                                        RoundedRectangle(cornerRadius: 6, style: .continuous)
                                            .strokeBorder(
                                                selected ? ToolrollPalette.live : ToolrollPalette.line,
                                                lineWidth: selected ? 2 : 1
                                            )
                                    )
                                    .opacity(selected ? 1.0 : 0.68)
                                }
                                .buttonStyle(.plain)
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
                        withAnimation(.easeOut(duration: 0.15)) {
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
                .background(ToolrollPalette.raised.opacity(enabled ? 0.9 : 0.4), in: Circle())
                .overlay(Circle().strokeBorder(ToolrollPalette.line, lineWidth: 1))
        }
        .buttonStyle(.plain)
        .disabled(!enabled)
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
