import AppKit
import SwiftUI
import ToolrollCore
import ToolrollSharedUI
import enum ToolrollShared.SendSetup

private struct LeadMenuBarHeightKey: PreferenceKey {
    static let defaultValue: CGFloat = 200
    static func reduce(value: inout CGFloat, nextValue: () -> CGFloat) {
        value = nextValue()
    }
}

struct LeadMenuBarRootView: View {
    @Bindable var store: WorkbenchStore
    @Bindable var controller: LeadMenuBarController

    var body: some View {
        LeadMenuBarView(store: store, controller: controller)
            .foregroundStyle(ToolrollPalette.ink)
            .tint(ToolrollPalette.tint)
            .workspaceTheme()
            .preferredColorScheme(WorkspaceThemeEngine.shared.preferredColorScheme)
    }
}

struct LeadMenuBarView: View {
    @Bindable var store: WorkbenchStore
    @Bindable var controller: LeadMenuBarController
    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    @FocusState private var composerFocused: Bool
    @State private var leadMemory = LeadThreadMemory()
    @State private var voiceFieldId = UUID()
    @State private var draftBeforeVoice: String = ""
    @State private var isDropTargeted = false

    private var voice: VoiceDictationController { VoiceDictationController.shared }
    private var leadName: String { store.leadChat.leadName }
    private var canAnimate: Bool { !reduceMotion && !WorkspaceThemeEngine.shared.config.reducedMotion }

    private var visibleMessages: [LeadMessage] {
        let joined = LeadTranscriptLayout.joinedMessageIDs(messages: store.leadChat.messages, live: store.liveLeadTurn)
        return store.leadChat.messages.filter { !($0.isOperator && joined.contains($0.id)) }
    }

    private var hasConversation: Bool {
        !visibleMessages.isEmpty || store.leadIsWorking
    }

    private var showConversation: Bool {
        controller.isExpanded && !controller.showingNeeds && hasConversation
    }

    private var showShortcutTip: Bool {
        !controller.settings.shortcutTipDismissed
            && !showConversation
            && !controller.showingNeeds
            && !voice.isListening
    }

    private var springMotion: Animation? {
        canAnimate ? .spring(response: 0.30, dampingFraction: 0.86) : nil
    }

    private var snappyMotion: Animation? {
        canAnimate ? .spring(response: 0.22, dampingFraction: 0.90) : nil
    }

    private var floatingShadowColor: Color {
        Color.black.opacity(colorScheme == .dark ? 0.40 : 0.14)
    }

    private var primaryInk: Color {
        colorScheme == .dark ? Color.white.opacity(0.92) : Color.black.opacity(0.88)
    }

    private var secondaryInk: Color {
        colorScheme == .dark ? Color.white.opacity(0.62) : Color.black.opacity(0.56)
    }

    private var panelShape: RoundedRectangle {
        RoundedRectangle(cornerRadius: 24, style: .continuous)
    }

    var body: some View {
        ZStack(alignment: .top) {
            VStack(spacing: 0) {
                if showConversation {
                    conversationArea
                        .transition(.opacity)
                } else if controller.showingNeeds {
                    needsDrawer
                        .padding(.top, 64)
                        .padding(.horizontal, 14)
                        .padding(.bottom, 8)
                        .transition(.opacity)
                } else {
                    Spacer(minLength: 68)
                }

                composerContainer
                    .padding(.horizontal, 12)
                    .padding(.bottom, 12)
            }

            floatingHeader
                .padding(.top, 10)
                .padding(.horizontal, 14)
        }
        .frame(width: LeadMenuBarLayout.panelWidth)
        .frame(height: showConversation ? 488 : nil)
        .toolrollGlassPanel(cornerRadius: 24, interactive: false)
        .overlay {
            panelShape
                .strokeBorder(
                    isDropTargeted
                        ? ToolrollPalette.tint
                        : Color.primary.opacity(colorScheme == .dark ? 0.16 : 0.10),
                    lineWidth: isDropTargeted ? 2 : 1
                )
                .allowsHitTesting(false)
        }
        .shadow(color: floatingShadowColor, radius: 22, y: 8)
        .padding(.horizontal, 4)
        .padding(.bottom, 12)
        .background(
            GeometryReader { geo in
                Color.clear.preference(key: LeadMenuBarHeightKey.self, value: geo.size.height)
            }
        )
        .onPreferenceChange(LeadMenuBarHeightKey.self) { height in
            controller.updatePanelHeight(height)
        }
        .onChange(of: controller.openSessionId) { _, _ in
            if store.leadIsWorking {
                controller.isExpanded = true
            }
            DispatchQueue.main.asyncAfter(deadline: .now() + 0.05) {
                composerFocused = true
            }
        }
        .onAppear {
            voice.write(into: $store.workDraftText, as: voiceFieldId)
            DispatchQueue.main.asyncAfter(deadline: .now() + 0.05) {
                composerFocused = true
            }
        }
        .onDisappear {
            voice.leave(voiceFieldId)
        }
        .onComposerPaste(isActive: controller.isVisible && !store.activeProfile.isDemo && composerFocused) { incoming in
            appendUniqueAttachments(incoming, to: &store.workDraftAttachments)
        }
        .onDrop(of: store.activeProfile.isDemo ? [] : ComposerDropHelper.acceptedTypes, isTargeted: $isDropTargeted) { providers in
            let box = store.homeDraft
            let sender = store.sender
            return ComposerDropHelper.handleDrop(
                providers: providers,
                onFolderDropped: { folderURL in
                    guard store.still(sender) != nil, !store.activeProfile.isDemo else { return }
                    store.pendingDroppedFolderURL = folderURL
                },
                onAttachments: { incoming in
                    appendUniqueAttachments(incoming, to: &box.wrappedValue.attachments)
                }
            )
        }
    }

    // MARK: - Floating Header (Lead Avatar + Pill + Top Controls)

    private var floatingHeader: some View {
        HStack(alignment: .top, spacing: 8) {
            leftHeaderControl
            Spacer(minLength: 8)
            rightHeaderControl
        }
        .overlay(alignment: .top) {
            leadIdentityButton
        }
    }

    @ViewBuilder
    private var leftHeaderControl: some View {
        if store.needsCount > 0 {
            Button {
                withAnimation(springMotion) {
                    controller.showingNeeds.toggle()
                }
            } label: {
                HStack(spacing: 5) {
                    StatusGlyph(tone: .needs, size: 12)
                    Text("\(store.needsCount)")
                        .font(.system(size: 11.5, weight: .semibold, design: .monospaced))
                        .foregroundStyle(primaryInk)
                        .monospacedDigit()
                }
                .padding(.horizontal, 9)
                .frame(height: 30)
                .toolrollGlassCapsule(interactive: true)
                .overlay(
                    Capsule()
                        .strokeBorder(
                            controller.showingNeeds ? ToolrollPalette.tint : Color.primary.opacity(colorScheme == .dark ? 0.16 : 0.10),
                            lineWidth: controller.showingNeeds ? 1.5 : 1
                        )
                )
            }
            .buttonStyle(LeadTactileButtonStyle(animate: canAnimate))
            .accessibilityLabel("\(store.needsCount) items need you")
            .help(controller.showingNeeds ? "Hide items needing you" : "Show items needing you")
        } else if hasConversation {
            Button {
                withAnimation(springMotion) {
                    controller.isExpanded.toggle()
                }
            } label: {
                Image(systemName: showConversation ? "chevron.up" : "bubble.left.and.bubble.right")
                    .font(.system(size: 12.5, weight: .medium))
                    .foregroundStyle(primaryInk)
                    .frame(width: 30, height: 30)
                    .toolrollGlassCapsule(interactive: true)
                    .overlay(
                        Circle()
                            .strokeBorder(Color.primary.opacity(colorScheme == .dark ? 0.16 : 0.10), lineWidth: 1)
                    )
            }
            .buttonStyle(LeadTactileButtonStyle(animate: canAnimate))
            .accessibilityLabel(showConversation ? "Collapse conversation" : "Show conversation")
            .help(showConversation ? "Collapse conversation" : "Show conversation")
        } else {
            Color.clear.frame(width: 30, height: 30)
        }
    }

    private var leadIdentityButton: some View {
        Button {
            guard hasConversation else {
                controller.openMainWindow(showingLead: true)
                return
            }
            withAnimation(canAnimate ? .spring(response: 0.30, dampingFraction: 0.86) : nil) {
                controller.showingNeeds = false
                controller.isExpanded.toggle()
            }
        } label: {
            VStack(spacing: -3) {
                LeadCompanionAvatar(
                    isWorking: store.leadIsWorking,
                    isListening: voice.isListening,
                    needsAttention: store.needsCount > 0,
                    audioLevel: voice.audioLevel,
                    animate: canAnimate && controller.isVisible
                )
                .zIndex(1)

                Text(leadName)
                    .font(.system(size: 13, weight: .semibold))
                    .foregroundStyle(primaryInk)
                    .lineLimit(1)
                    .padding(.horizontal, 13)
                    .padding(.vertical, 4)
                    .background(
                        colorScheme == .dark ? Color.white.opacity(0.14) : Color.black.opacity(0.06),
                        in: Capsule()
                    )
                    .toolrollGlassCapsule(interactive: true)
                    .overlay(
                        Capsule()
                            .strokeBorder(Color.primary.opacity(colorScheme == .dark ? 0.22 : 0.12), lineWidth: 1)
                    )
            }
        }
        .buttonStyle(LeadTactileButtonStyle(animate: canAnimate))
        .accessibilityLabel(hasConversation ? "\(leadName), \(showConversation ? "collapse" : "expand") conversation" : "Open \(leadName) in Toolroll")
        .help(hasConversation ? (showConversation ? "Collapse conversation" : "Expand conversation") : "Open \(leadName) in Toolroll")
    }

    private var rightHeaderControl: some View {
        ZStack {
            Circle()
                .fill(Color.clear)
                .frame(width: 30, height: 30)
                .toolrollGlassCapsule(interactive: true)
                .overlay(
                    Circle()
                        .strokeBorder(Color.primary.opacity(colorScheme == .dark ? 0.16 : 0.10), lineWidth: 1)
                )

            Image(systemName: "ellipsis")
                .font(.system(size: 13, weight: .semibold))
                .foregroundStyle(primaryInk)
                .allowsHitTesting(false)

            Menu {
                Button("Open \(leadName) in Toolroll", systemImage: "macwindow") {
                    controller.openMainWindow(showingLead: true)
                }
                Button("New \(leadName) conversation", systemImage: "square.and.pencil") {
                    Task { [sender = store.sender] in
                        await store.newLeadConversation(from: sender)
                    }
                }
                .disabled(store.isStartingLeadConversation)

                Divider()

                Button("Floating Overlay (\(CardOverlayController.shared.settings.shortcut.displayLabel))", systemImage: "rectangle.on.rectangle") {
                    controller.hide(restoreFocus: false)
                    CardOverlayController.shared.toggle()
                }
                Button("Refresh", systemImage: "arrow.clockwise") {
                    Task { await store.refreshAll() }
                }
                if AutoUpdater.shared.hasUpdate || AutoUpdater.shared.newerService != nil {
                    Button(AutoUpdater.shared.menuTitle, systemImage: "arrow.down.circle") {
                        controller.openMainWindow()
                        store.showSettings(.about)
                        AutoUpdater.shared.check()
                    }
                }

                Divider()

                Button("Keyboard Settings…", systemImage: "keyboard") {
                    controller.openKeyboardSettings()
                }
                Button("Quit Toolroll", systemImage: "power") {
                    NSApp.terminate(nil)
                }
            } label: {
                Color.clear
                    .frame(width: 30, height: 30)
                    .contentShape(Circle())
            }
            .menuStyle(.borderlessButton)
            .menuIndicator(.hidden)
            .frame(width: 30, height: 30)
        }
        .frame(width: 30, height: 30)
        .accessibilityLabel("More actions")
        .help("More actions")
    }

    // MARK: - Conversation Area

    private var conversationArea: some View {
        ScrollViewReader { proxy in
            ScrollView {
                LazyVStack(alignment: .leading, spacing: 14) {
                    ForEach(visibleMessages.suffix(24)) { message in
                        LeadMessageRow(
                            message: message,
                            memory: leadMemory,
                            answer: "menubar-\(message.id)",
                            account: store.activeProfile.account,
                            leadName: leadName,
                            wide: false,
                            onOpenLink: { link in
                                controller.hide(restoreFocus: false)
                                ToolrollWindowCoordinator.shared.showMainWindow()
                                Task { await store.openLeadLink(link) }
                            },
                            onOpenTask: { item, active in
                                controller.hide(restoreFocus: false)
                                ToolrollWindowCoordinator.shared.showMainWindow()
                                store.act { await store.openLeadTask(item, active: active) }
                            }
                        )
                    }

                    if store.leadIsWorking {
                        LeadLiveAnswer(
                            turn: store.liveLeadTurn,
                            sentAt: store.leadTurnStartedAt,
                            answer: "menubar-live",
                            memory: leadMemory
                        )
                    }

                    Color.clear
                        .frame(height: 2)
                        .id("menubar-bottom")
                }
                .environment(\.newestLeadTasks, leadMemory.newestTasks(visibleMessages))
                .padding(.top, 78)
                .padding(.horizontal, 16)
                .padding(.bottom, 18)
            }
            .mask {
                VStack(spacing: 0) {
                    LinearGradient(
                        stops: [
                            .init(color: .clear, location: 0.0),
                            .init(color: .clear, location: 0.50),
                            .init(color: .black.opacity(0.55), location: 0.78),
                            .init(color: .black, location: 1.0),
                        ],
                        startPoint: .top,
                        endPoint: .bottom
                    )
                    .frame(height: 94)
                    Color.black
                    LinearGradient(
                        stops: [
                            .init(color: .black, location: 0.0),
                            .init(color: .clear, location: 1.0),
                        ],
                        startPoint: .top,
                        endPoint: .bottom
                    )
                    .frame(height: 16)
                }
            }
            .onAppear {
                proxy.scrollTo("menubar-bottom", anchor: .bottom)
            }
            .onChange(of: visibleMessages.last?.id) { _, _ in
                withAnimation(canAnimate ? .easeOut(duration: 0.2) : nil) {
                    proxy.scrollTo("menubar-bottom", anchor: .bottom)
                }
            }
            .onChange(of: store.liveLeadTurn?.text) { _, _ in
                proxy.scrollTo("menubar-bottom", anchor: .bottom)
            }
        }
    }

    // MARK: - Inline Needs Drawer

    private var needsDrawer: some View {
        VStack(alignment: .leading, spacing: 6) {
            HStack {
                Text("Needs you")
                    .font(.system(size: 12, weight: .semibold))
                    .foregroundStyle(ToolrollPalette.muted)
                Spacer()
                Button("Open Toolroll") {
                    controller.openMainWindow()
                }
                .font(.system(size: 11.5, weight: .medium))
                .buttonStyle(.plain)
                .foregroundStyle(ToolrollPalette.tint)
            }
            .padding(.horizontal, 4)

            ScrollView {
                VStack(alignment: .leading, spacing: 4) {
                    ForEach(store.turboNeeds.prefix(5), id: \.id) { need in
                        if let id = need.turboThreadId {
                            needRowButton(title: store.turboTitle(need), subtitle: "Allow this step?") {
                                controller.openMainWindow()
                                store.openTurboChat(id)
                            }
                        }
                    }

                    ForEach(store.waitingEverywhere.prefix(6)) { row in
                        needRowButton(title: row.title, subtitle: row.project) {
                            controller.openMainWindow(selectingTaskId: row.id)
                        }
                    }

                    if store.workRowsResponse.forYou != nil {
                        ForEach(store.otherAsks.prefix(5), id: \.id) { ask in
                            needRowButton(title: ask.words, subtitle: nil) {
                                controller.openMainWindow()
                                store.openAsk(ask)
                            }
                        }
                    }
                }
            }
            .frame(maxHeight: 200)
        }
        .padding(10)
        .background(
            Color.primary.opacity(colorScheme == .dark ? 0.06 : 0.04),
            in: RoundedRectangle(cornerRadius: 16, style: .continuous)
        )
    }

    private func needRowButton(title: String, subtitle: String?, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            HStack(spacing: 8) {
                StatusGlyph(tone: .needs, size: 12)
                VStack(alignment: .leading, spacing: 1) {
                    Text(title)
                        .font(.system(size: 12.5, weight: .medium))
                        .foregroundStyle(ToolrollPalette.ink)
                        .lineLimit(1)
                    if let subtitle, !subtitle.isEmpty {
                        Text(subtitle)
                            .font(.system(size: 11))
                            .foregroundStyle(ToolrollPalette.muted)
                            .lineLimit(1)
                    }
                }
                Spacer(minLength: 4)
                Image(systemName: "chevron.right")
                    .font(.system(size: 10, weight: .semibold))
                    .foregroundStyle(ToolrollPalette.muted)
            }
            .padding(.horizontal, 10)
            .padding(.vertical, 7)
            .contentShape(RoundedRectangle(cornerRadius: 10, style: .continuous))
        }
        .buttonStyle(.plain)
        .toolrollHoverSurface(cornerRadius: 10)
    }

    // MARK: - Composer Container (Shortcut Tip + Composer / Voice Mode)

    private var composerContainer: some View {
        VStack(alignment: .leading, spacing: 8) {
            if let droppedFolder = store.pendingDroppedFolderURL {
                DroppedFolderProjectBar(
                    folderURL: droppedFolder,
                    existingProjectName: store.registeredProjectName(forFolderURL: droppedFolder),
                    onConfirm: {
                        Task { [sender = store.sender] in await store.confirmDroppedProjectFolder(droppedFolder, from: sender) }
                    },
                    onAttachAsContext: {
                        store.attachDroppedFolderAsContext(droppedFolder)
                    },
                    onDismiss: {
                        store.dismissDroppedProjectFolder()
                    }
                )
            }

            LeadSendRecovery(store: store)

            if store.leadChat.canSend || store.activeProfile.isDemo, let problem = store.workDraft.problem {
                Text(verbatim: problem)
                    .font(.callout)
                    .foregroundStyle(ToolrollPalette.danger)
                    .fixedSize(horizontal: false, vertical: true)
                    .padding(.horizontal, 6)
            }

            if let voiceError = voice.errorMessage {
                Text(verbatim: voiceError)
                    .font(.callout)
                    .foregroundStyle(ToolrollPalette.danger)
                    .fixedSize(horizontal: false, vertical: true)
                    .padding(.horizontal, 6)
            }

            if !store.workDraftAttachments.isEmpty {
                ComposerAttachmentStrip(attachments: store.workDraftAttachments) { removedId in
                    store.workDraftAttachments.removeAll { $0.id == removedId }
                }
                .padding(.horizontal, 4)
            }

            if voice.isListening, !voice.liveTranscript.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                Text(voice.liveTranscript)
                    .font(.system(size: 12.5))
                    .foregroundStyle(ToolrollPalette.ink.opacity(0.9))
                    .lineLimit(3)
                    .padding(.horizontal, 12)
                    .padding(.vertical, 6)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .background(
                        Color.primary.opacity(colorScheme == .dark ? 0.07 : 0.05),
                        in: RoundedRectangle(cornerRadius: 12, style: .continuous)
                    )
            }

            VStack(spacing: 6) {
                if showShortcutTip {
                    shortcutTipCard
                        .transition(.opacity.combined(with: .scale(scale: 0.98)))
                }

                if voice.isListening {
                    voiceComposerPill
                        .transition(.opacity)
                } else {
                    textComposerPill
                        .transition(.opacity)
                }
            }
            .padding(showShortcutTip ? 6 : 0)
            .background {
                if showShortcutTip {
                    RoundedRectangle(cornerRadius: 20, style: .continuous)
                        .fill(Color.primary.opacity(colorScheme == .dark ? 0.07 : 0.04))
                        .overlay(
                            RoundedRectangle(cornerRadius: 20, style: .continuous)
                                .strokeBorder(Color.primary.opacity(colorScheme == .dark ? 0.14 : 0.09), lineWidth: 1)
                        )
                }
            }
        }
    }

    private var shortcutTipCard: some View {
        HStack(alignment: .top, spacing: 10) {
            Button {
                withAnimation(snappyMotion) {
                    controller.dismissShortcutTip()
                }
            } label: {
                Image(systemName: "xmark")
                    .font(.system(size: 10, weight: .semibold))
                    .foregroundStyle(secondaryInk)
                    .frame(width: 20, height: 20)
                    .contentShape(Circle())
            }
            .buttonStyle(LeadTactileButtonStyle(animate: canAnimate))
            .accessibilityLabel("Dismiss shortcut tip")

            VStack(alignment: .leading, spacing: 4) {
                HStack(spacing: 5) {
                    Text("Press")
                        .font(.system(size: 12.5, weight: .semibold))
                    ForEach(controller.settings.keycapParts, id: \.self) { keycap in
                        Text(keycap)
                            .font(.system(size: 11.5, weight: .semibold, design: .rounded))
                            .frame(minWidth: 22, minHeight: 20)
                            .padding(.horizontal, 4)
                            .background(
                                Color.primary.opacity(colorScheme == .dark ? 0.16 : 0.09),
                                in: RoundedRectangle(cornerRadius: 5.5, style: .continuous)
                            )
                    }
                    Text("to show \(leadName)")
                        .font(.system(size: 12.5, weight: .semibold))
                }
                .foregroundStyle(primaryInk)

                HStack(spacing: 0) {
                    Text("You can change this shortcut in ")
                        .font(.system(size: 12))
                        .foregroundStyle(secondaryInk)
                    Button("Settings") {
                        controller.openKeyboardSettings()
                    }
                    .buttonStyle(.plain)
                    .font(.system(size: 12, weight: .medium))
                    .foregroundStyle(primaryInk)
                    .underline()
                    Text(".")
                        .font(.system(size: 12))
                        .foregroundStyle(secondaryInk)
                }
            }
            Spacer(minLength: 0)
        }
        .padding(.horizontal, 10)
        .padding(.vertical, 9)
        .background(
            Color.primary.opacity(colorScheme == .dark ? 0.08 : 0.05),
            in: RoundedRectangle(cornerRadius: 14, style: .continuous)
        )
    }

    private var textComposerPill: some View {
        HStack(alignment: .bottom, spacing: 6) {
            Button {
                pickAttachments()
            } label: {
                Image(systemName: "plus")
                    .font(.system(size: 14, weight: .medium))
                    .foregroundStyle(primaryInk)
                    .frame(width: 28, height: 28)
                    .contentShape(Circle())
            }
            .buttonStyle(LeadTactileButtonStyle(animate: canAnimate))
            .disabled(store.activeProfile.isDemo)
            .accessibilityLabel("Attach file or image")
            .help("Attach file or image")

            TextField(
                "Message \(leadName)…",
                text: $store.workDraftText,
                axis: .vertical
            )
            .textFieldStyle(.plain)
            .font(.system(size: 13.5))
            .foregroundStyle(primaryInk)
            .lineLimit(1...5)
            .focused($composerFocused)
            .draftHistory(store: store, thread: "home", focused: composerFocused, draft: $store.workDraft)
            .onSubmit { sendMessage() }
            .padding(.vertical, 5.5)
            .frame(maxWidth: .infinity, minHeight: 28, alignment: .leading)

            Button {
                startVoiceDictation()
            } label: {
                Image(systemName: "mic")
                    .font(.system(size: 13.5, weight: .medium))
                    .foregroundStyle(primaryInk.opacity(0.85))
                    .frame(width: 28, height: 28)
                    .contentShape(Circle())
            }
            .buttonStyle(LeadTactileButtonStyle(animate: canAnimate))
            .accessibilityLabel("Start voice dictation")
            .help("Dictate message")

            if store.leadIsWorking && store.workDraft.isEmpty {
                Button {
                    Task { [sender = store.sender] in await store.stopLeadTurn(from: sender) }
                } label: {
                    Image(systemName: "stop.fill")
                        .font(.system(size: 11, weight: .bold))
                        .foregroundStyle(primaryInk)
                        .frame(width: 28, height: 28)
                        .background(Color.primary.opacity(colorScheme == .dark ? 0.14 : 0.10), in: Circle())
                }
                .buttonStyle(LeadTactileButtonStyle(animate: canAnimate))
                .disabled(!store.leadCanStop)
                .accessibilityLabel("Stop \(leadName)")
                .help("Stop \(leadName)")
            } else {
                let sendDisabled = store.workDraft.isEmpty
                    || store.workDraft.isSending
                    || (!store.leadChat.canSend && !store.activeProfile.isDemo)
                Button {
                    sendMessage()
                } label: {
                    Image(systemName: "arrow.up")
                        .font(.system(size: 12.5, weight: .bold))
                        .foregroundStyle(sendDisabled ? primaryInk.opacity(0.36) : ToolrollPalette.onTint)
                        .frame(width: 28, height: 28)
                        .background(
                            sendDisabled
                                ? Color.primary.opacity(colorScheme == .dark ? 0.10 : 0.08)
                                : ToolrollPalette.tint,
                            in: Circle()
                        )
                }
                .buttonStyle(LeadTactileButtonStyle(animate: canAnimate))
                .disabled(sendDisabled)
                .accessibilityLabel(store.workDraft.problem == nil ? "Send message" : "Retry sending message")
                .help("Send (↩)")
            }
        }
        .padding(.horizontal, 8)
        .padding(.vertical, 6)
        .background {
            if !showShortcutTip {
                RoundedRectangle(cornerRadius: 20, style: .continuous)
                    .fill(Color.primary.opacity(colorScheme == .dark ? 0.08 : 0.05))
                    .overlay(
                        RoundedRectangle(cornerRadius: 20, style: .continuous)
                            .strokeBorder(Color.primary.opacity(colorScheme == .dark ? 0.14 : 0.10), lineWidth: 1)
                    )
            }
        }
    }

    private var voiceComposerPill: some View {
        HStack(spacing: 8) {
            Button {
                voice.stopListening()
                store.workDraftText = draftBeforeVoice
            } label: {
                Image(systemName: "xmark")
                    .font(.system(size: 11.5, weight: .semibold))
                    .foregroundStyle(primaryInk)
                    .frame(width: 28, height: 28)
                    .background(Color.primary.opacity(colorScheme == .dark ? 0.12 : 0.08), in: Circle())
            }
            .buttonStyle(LeadTactileButtonStyle(animate: canAnimate))
            .accessibilityLabel("Cancel voice dictation")
            .help("Cancel dictation (⎋)")

            LeadVoiceWaveformDots(level: voice.audioLevel, animate: canAnimate, ink: primaryInk)
                .frame(maxWidth: .infinity)
                .frame(height: 24)

            Button {
                voice.stopListening()
            } label: {
                Image(systemName: "stop.fill")
                    .font(.system(size: 10.5, weight: .bold))
                    .foregroundStyle(primaryInk)
                    .frame(width: 28, height: 28)
                    .background(Color.primary.opacity(colorScheme == .dark ? 0.16 : 0.10), in: Circle())
            }
            .buttonStyle(LeadTactileButtonStyle(animate: canAnimate))
            .accessibilityLabel("Stop voice dictation")
            .help("Stop and edit")

            let canSendVoice = !store.workDraft.isEmpty && (store.leadChat.canSend || store.activeProfile.isDemo)
            Button {
                voice.stopListening()
                sendMessage()
            } label: {
                Image(systemName: "arrow.up")
                    .font(.system(size: 12.5, weight: .bold))
                    .foregroundStyle(canSendVoice ? ToolrollPalette.onTint : primaryInk.opacity(0.36))
                    .frame(width: 28, height: 28)
                    .background(
                        canSendVoice
                            ? ToolrollPalette.tint
                            : Color.primary.opacity(colorScheme == .dark ? 0.10 : 0.08),
                        in: Circle()
                    )
            }
            .buttonStyle(LeadTactileButtonStyle(animate: canAnimate))
            .disabled(!canSendVoice)
            .accessibilityLabel("Send dictated message")
            .help("Stop and send")
        }
        .padding(.horizontal, 8)
        .padding(.vertical, 6)
        .background(
            Capsule()
                .fill(Color.primary.opacity(colorScheme == .dark ? 0.09 : 0.05))
                .overlay(
                    Capsule()
                        .strokeBorder(ToolrollPalette.tint.opacity(0.45), lineWidth: 1.2)
                )
        )
    }

    // MARK: - Actions

    private func startVoiceDictation() {
        draftBeforeVoice = store.workDraftText
        voice.write(into: $store.workDraftText, as: voiceFieldId)
        voice.startListening(mode: .handsFree)
    }

    private func pickAttachments() {
        controller.isPresentingModalPicker = true
        let picked = ComposerPanelPicker.pickImagesOrFiles()
        controller.isPresentingModalPicker = false
        if !picked.isEmpty {
            appendUniqueAttachments(picked, to: &store.workDraftAttachments)
        }
        composerFocused = true
    }

    private func sendMessage(setup: SendSetup? = nil) {
        let trimmed = store.workDraftText.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty || !store.workDraftAttachments.isEmpty else { return }
        let send = store.submitLeadDraft(store.homeDraft, text: trimmed, project: nil, setup: setup)
        if send != nil {
            withAnimation(canAnimate ? .spring(response: 0.30, dampingFraction: 0.86) : nil) {
                controller.showingNeeds = false
                controller.isExpanded = true
            }
        }
    }
}

// MARK: - Tactile Micro-Interaction Button Style

private struct LeadTactileButtonStyle: ButtonStyle {
    let animate: Bool
    @State private var hovered = false

    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .scaleEffect(animate && configuration.isPressed ? 0.93 : 1.0)
            .opacity(configuration.isPressed ? 0.84 : (hovered ? 1.0 : 0.95))
            .animation(animate ? .spring(response: 0.20, dampingFraction: 0.78) : nil, value: configuration.isPressed)
            .onHover { hovered = $0 }
    }
}

// MARK: - Expressive Lead Dot Companion Avatar

private struct LeadCompanionAvatar: View {
    let isWorking: Bool
    let isListening: Bool
    let needsAttention: Bool
    let audioLevel: Float
    let animate: Bool

    @Environment(\.colorScheme) private var colorScheme

    var body: some View {
        TimelineView(.animation(minimumInterval: animate ? (isWorking || isListening ? 1.0 / 24.0 : 1.0 / 12.0) : 1.0, paused: !animate)) { context in
            let t = context.date.timeIntervalSinceReferenceDate
            let isBlinking = animate && !isListening && !isWorking && t.truncatingRemainder(dividingBy: 4.6) > 4.46
            let pulse = isListening ? CGFloat(min(1, max(0, audioLevel))) * 0.14 : (isWorking && animate ? CGFloat(sin(t * 3.4) * 0.04) : 0)

            ZStack {
                if isListening || isWorking {
                    Circle()
                        .fill(ToolrollPalette.tint.opacity(isListening ? 0.24 : 0.18))
                        .frame(width: 36 + pulse * 44, height: 36 + pulse * 44)
                        .blur(radius: 5)
                }

                // Tactile companion orb
                Circle()
                    .fill(
                        LinearGradient(
                            colors: [
                                Color(white: colorScheme == .dark ? 0.19 : 0.17),
                                Color(white: colorScheme == .dark ? 0.09 : 0.08),
                            ],
                            startPoint: .top,
                            endPoint: .bottom
                        )
                    )
                    .frame(width: 34, height: 34)
                    .overlay(
                        Circle()
                            .strokeBorder(
                                LinearGradient(
                                    colors: [
                                        Color.white.opacity(0.32),
                                        Color.white.opacity(0.06),
                                    ],
                                    startPoint: .top,
                                    endPoint: .bottom
                                ),
                                lineWidth: 1
                            )
                    )
                    .shadow(color: Color.black.opacity(0.28), radius: 5, y: 2)

                // Expressive eyes
                if isWorking {
                    HStack(spacing: 3.5) {
                        ForEach(0..<3, id: \.self) { index in
                            let phase = animate ? sin(t * 5.2 - Double(index) * 0.85) : 0
                            Circle()
                                .fill(Color.white.opacity(0.88))
                                .frame(width: 3.6, height: 3.6)
                                .offset(y: CGFloat(phase) * 2.0)
                        }
                    }
                } else {
                    HStack(spacing: 6) {
                        eyeView(blinking: isBlinking)
                        eyeView(blinking: isBlinking)
                    }
                    .offset(y: -0.5)
                }
            }
            .frame(width: 40, height: 40)
            .overlay(alignment: .topTrailing) {
                if needsAttention {
                    Circle()
                        .fill(DesignTokens.statusNeeds)
                        .frame(width: 9, height: 9)
                        .overlay(Circle().strokeBorder(Color.black.opacity(0.35), lineWidth: 1))
                        .offset(x: -2, y: 3)
                }
            }
            .scaleEffect(1 + pulse * 0.4)
        }
    }

    private func eyeView(blinking: Bool) -> some View {
        Capsule()
            .fill(isListening ? ToolrollPalette.tint : Color.white.opacity(0.92))
            .frame(width: isListening ? 4.2 : 3.6, height: blinking ? 1.4 : (isListening ? 6.8 : 5.6))
    }
}

// MARK: - Live Dotted Voice Waveform

private struct LeadVoiceWaveformDots: View {
    let level: Float
    let animate: Bool
    let ink: Color
    private let dotCount = 26

    var body: some View {
        TimelineView(.animation(minimumInterval: animate ? 1.0 / 24.0 : 1.0, paused: !animate)) { context in
            let t = context.date.timeIntervalSinceReferenceDate
            let normalized = CGFloat(min(1, max(0.08, level)))
            HStack(spacing: 4) {
                ForEach(0..<dotCount, id: \.self) { index in
                    let centerDistance = abs(CGFloat(index) - CGFloat(dotCount - 1) / 2.0) / (CGFloat(dotCount) / 2.0)
                    let envelope = max(0.25, 1.0 - centerDistance * 0.72)
                    let wave = animate ? (0.5 + 0.5 * sin(t * 7.5 + Double(index) * 0.55)) : 0.4
                    let barHeight = 3.0 + (animate ? normalized * envelope * CGFloat(wave) * 15.0 : 2.0)
                    Capsule()
                        .fill(ink.opacity(0.45 + Double(normalized * envelope) * 0.45))
                        .frame(width: 3, height: barHeight)
                }
            }
        }
    }
}

// MARK: - Settings Section (Settings -> Keyboard)

struct LeadMenuBarSettingsSection: View {
    @Bindable var controller: LeadMenuBarController
    @State private var isRecording = false
    @State private var keyMonitor: Any? = nil

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            Toggle("Menu bar Lead shortcut", isOn: Binding(
                get: { controller.settings.enabled },
                set: { controller.setEnabled($0) }
            ))
            Text("Open the menu bar Lead companion from any app.")
                .font(.callout)
                .foregroundStyle(.secondary)
            HStack {
                Button(isRecording ? "Press shortcut… (Esc to cancel)" : controller.settings.shortcut.displayLabel) {
                    toggleRecording()
                }
                .accessibilityLabel(isRecording ? "Press shortcut, Escape to cancel" : "Change menu bar shortcut, \(controller.settings.shortcut.displayLabel)")
                if !isRecording && controller.settings.shortcut != LeadMenuBarSettings.defaultShortcut {
                    Button("Reset to \(LeadMenuBarSettings.defaultShortcut.displayLabel)") {
                        _ = controller.resetShortcutToDefault()
                    }
                }
                Spacer()
                Button("Preview") {
                    stopRecording()
                    controller.show()
                }
            }
            if let error = controller.registrationError {
                Label(error, systemImage: "exclamationmark.circle")
                    .foregroundStyle(ToolrollPalette.danger)
            }
        }
        .onDisappear {
            stopRecording()
        }
    }

    private func toggleRecording() {
        if isRecording {
            stopRecording()
            return
        }
        isRecording = true
        keyMonitor = NSEvent.addLocalMonitorForEvents(matching: .keyDown) { event in
            if event.keyCode == 53 {
                stopRecording()
                return nil
            }
            let flags = event.modifierFlags.intersection(.deviceIndependentFlagsMask)
            var carbonMods: UInt32 = 0
            if flags.contains(.control) { carbonMods |= CardOverlayShortcut.controlMask }
            if flags.contains(.option) { carbonMods |= CardOverlayShortcut.optionMask }
            if flags.contains(.shift) { carbonMods |= CardOverlayShortcut.shiftMask }
            if flags.contains(.command) { carbonMods |= CardOverlayShortcut.commandMask }
            let code = UInt32(event.keyCode)
            let label = CardOverlayShortcut.keyLabelForCode(code)
                ?? event.charactersIgnoringModifiers?.uppercased()
                ?? ""
            guard !label.isEmpty else { return nil }
            let candidate = CardOverlayShortcut(keyCode: code, carbonModifiers: carbonMods, keyLabel: label)
            _ = controller.updateShortcut(candidate)
            stopRecording()
            return nil
        }
    }

    private func stopRecording() {
        isRecording = false
        if let keyMonitor {
            NSEvent.removeMonitor(keyMonitor)
            self.keyMonitor = nil
        }
    }
}
