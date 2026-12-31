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

private struct LeadMenuBarHeightObserver: ViewModifier {
    let onChange: (CGFloat) -> Void

    func body(content: Content) -> some View {
        if #available(macOS 15.0, *) {
            content.onGeometryChange(for: CGFloat.self) { $0.size.height } action: { _, height in
                onChange(height)
            }
        } else {
            content
                .background(
                    GeometryReader { geo in
                        Color.clear.preference(key: LeadMenuBarHeightKey.self, value: geo.size.height)
                    }
                )
                .onPreferenceChange(LeadMenuBarHeightKey.self, perform: onChange)
        }
    }
}

@MainActor
enum LeadMenuBarSurface {
    static func fill(solid: Bool) -> Color {
        solid ? ToolrollPalette.paper : ToolrollPalette.ground.opacity(0.86)
    }
}

struct LeadMenuBarRootView: View {
    @Bindable var store: WorkbenchStore
    @Bindable var controller: LeadMenuBarController

    var body: some View {
        LeadMenuBarView(store: store, controller: controller)
            .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .top)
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
    @Environment(\.accessibilityReduceTransparency) private var reduceTransparency
    private var leadMemory: LeadThreadMemory { store.menuBarTranscript.memory }
    @State private var isDropTargeted = false

    private var voice: VoiceDictationController { controller.voice }
    private var leadName: String { store.leadChat.leadName }
    private var canAnimate: Bool { controller.isVisible && !reduceMotion && !WorkspaceThemeEngine.shared.config.reducedMotion }

    private var visibleMessages: [LeadMessage] { store.menuBarTranscript.messages }

    private var hasConversation: Bool {
        !visibleMessages.isEmpty || store.leadIsWorking
    }

    private var showConversation: Bool {
        controller.isExpanded && !controller.showingNeeds && hasConversation
    }

    private var showShortcutTip: Bool {
        controller.settings.enabled && controller.registrationError == nil && !controller.settings.shortcutTipDismissed
            && !showConversation
            && !controller.showingNeeds
            && !controller.dictating && store.workDraft.problem == nil
    }

    private var springMotion: Animation? {
        canAnimate ? .snappy(duration: DesignTokens.motionPage) : nil
    }

    private var snappyMotion: Animation? {
        canAnimate ? .snappy(duration: DesignTokens.motionQuick) : nil
    }

    private var floatingShadowColor: Color {
        Color.black.opacity(colorScheme == .dark ? 0.40 : 0.12)
    }

    private var primaryInk: Color {
        var values = EnvironmentValues()
        values.colorScheme = colorScheme
        return Color(ToolrollPalette.ink.resolve(in: values))
    }

    private var panelShape: RoundedRectangle {
        RoundedRectangle(cornerRadius: DesignTokens.Radius.shelf, style: .continuous)
    }

    private var showsDrawer: Bool {
        showConversation || controller.showingNeeds
    }

    var body: some View {
        VStack(spacing: 8) {
            floatingHeader
                .padding(.top, 10)
                .padding(.horizontal, 14)
                .layoutPriority(1)
            if showConversation {
                conversationArea
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
                    .clipped()
                    .transition(.opacity)
            } else if controller.showingNeeds {
                needsDrawer
                    .padding(.horizontal, 14)
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
                    .transition(.opacity)
            }
            composerContainer
                .padding(.horizontal, 12)
                .padding(.bottom, 12)
                .layoutPriority(1)
        }
        .frame(maxWidth: LeadMenuBarLayout.panelWidth - 8)
        .frame(
            minHeight: showsDrawer ? 0 : nil,
            idealHeight: showsDrawer ? controller.expandedHeight : nil,
            maxHeight: showsDrawer ? controller.expandedHeight : nil,
            alignment: .top
        )
        .fixedSize(horizontal: false, vertical: !showsDrawer)
        .background(LeadMenuBarSurface.fill(solid: reduceTransparency || !WorkspaceThemeEngine.shared.glass), in: panelShape)
        .toolrollGlassPanel(cornerRadius: DesignTokens.Radius.shelf)
        .overlay {
            if isDropTargeted {
                panelShape.strokeBorder(ToolrollPalette.tint, lineWidth: 2).allowsHitTesting(false)
            }
        }
        .shadow(color: floatingShadowColor, radius: 24, y: 8)
        .padding(.horizontal, 4)
        .padding(.bottom, 12)
        .modifier(LeadMenuBarHeightObserver { height in
            if !showsDrawer {
                controller.updatePanelHeight(height)
            }
        })
        .onChange(of: showsDrawer, initial: true) { _, expanded in
            controller.setDrawerExpanded(expanded)
        }
        .onChange(of: controller.isVisible ? controller.openSessionId : nil, initial: true) { _, session in
            composerFocused = session != nil && !controller.offscreen
            controller.composerFocused = composerFocused
        }
        .onChange(of: store.needsCount) { _, count in
            if count == 0 { controller.showingNeeds = false }
        }
        .onChange(of: composerFocused) { _, focused in
            controller.composerFocused = controller.isVisible && focused
        }
        .onDrop(of: store.activeProfile.isDemo ? [] : ComposerDropHelper.acceptedTypes, isTargeted: $isDropTargeted) { providers in
            let session = controller.openSessionId
            let box = store.homeDraft
            let sender = store.sender
            return ComposerDropHelper.handleDrop(
                providers: providers,
                onFolderDropped: { folderURL in
                    guard controller.isVisible, controller.openSessionId == session, store.still(sender) != nil, !store.activeProfile.isDemo else { return }
                    store.pendingDroppedFolderURL = folderURL
                },
                onAttachments: { incoming in
                    guard store.still(sender) != nil, !store.activeProfile.isDemo else { return }
                    appendUniqueAttachments(incoming, to: &box.wrappedValue.attachments)
                }
            )
        }
    }

    private var floatingHeader: some View {
        HStack(alignment: .top, spacing: 8) {
            leftHeaderControl.frame(maxWidth: .infinity, alignment: .leading)
            leadIdentityButton.frame(maxWidth: .infinity)
            rightHeaderControl.frame(maxWidth: .infinity, alignment: .trailing)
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
                Text(controller.showingNeeds ? "Back" : "Needs you (\(store.needsCount))")
                    .font(DesignTokens.typeCallout.weight(.semibold))
                    .monospacedDigit()
                    .foregroundStyle(primaryInk)
                    .padding(.horizontal, 8)
                    .frame(minHeight: 30)
                    .background(ToolrollPalette.raised, in: RoundedRectangle(cornerRadius: DesignTokens.Radius.field))
            }
            .buttonStyle(LeadTactileButtonStyle(animate: canAnimate))
            .accessibilityIdentifier("lead.needs.\(store.needsCount)")
            .accessibilityLabel(controller.showingNeeds ? "Back" : "Needs you, \(store.needsCount)")
            .help(controller.showingNeeds ? "Hide items needing you" : "Show items needing you")
        } else if hasConversation {
            Button {
                withAnimation(springMotion) {
                    controller.isExpanded.toggle()
                }
            } label: {
                Image(systemName: showConversation ? "chevron.up" : "bubble.left.and.bubble.right")
                    .font(DesignTokens.typeCallout.weight(.medium))
                    .foregroundStyle(primaryInk)
                    .frame(width: 30, height: 30)
                    .background(ToolrollPalette.raised, in: Circle())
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
            withAnimation(canAnimate ? .snappy(duration: DesignTokens.motionPage) : nil) {
                let expand = !showConversation
                controller.showingNeeds = false
                controller.isExpanded = expand
            }
        } label: {
            VStack(spacing: -3) {
                LeadCompanionAvatar(
                    isWorking: store.leadIsWorking,
                    isListening: controller.dictating,
                    audioLevel: controller.dictating && canAnimate ? voice.audioLevel : 0,
                    animate: canAnimate
                )
                .zIndex(1)

                Text(controller.dictating ? "Listening" : store.leadIsWorking ? "Working" : leadName)
                    .font(DesignTokens.typeHeadline)
                    .foregroundStyle(primaryInk)
                    .lineLimit(2)
                    .padding(.top, 4)
            }
        }
        .buttonStyle(LeadTactileButtonStyle(animate: canAnimate))
        .accessibilityLabel(hasConversation ? "\(leadName), \(showConversation ? "collapse" : "expand") conversation" : "Open \(leadName) in Toolroll")
        .accessibilityValue(controller.dictating ? "Listening" : store.leadIsWorking ? "Working" : "")
        .help(hasConversation ? (showConversation ? "Collapse conversation" : "Expand conversation") : "Open \(leadName) in Toolroll")
    }

    private var rightHeaderControl: some View {
        ZStack {
            Circle()
                .fill(ToolrollPalette.raised)
                .frame(width: 30, height: 30)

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

                if controller.usesLiveServices && !store.activeProfile.isDemo {
                    Button("Floating overlay (\(CardOverlayController.shared.settings.shortcut.displayLabel))", systemImage: "rectangle.on.rectangle") {
                        controller.hide(restoreFocus: false)
                        CardOverlayController.shared.toggle()
                    }
                    Button("Refresh", systemImage: "arrow.clockwise") {
                        controller.refresh()
                    }
                    if AutoUpdater.shared.hasUpdate || AutoUpdater.shared.newerService != nil {
                        Button(AutoUpdater.shared.menuTitle, systemImage: "arrow.down.circle") {
                            controller.openMainWindow()
                            store.showSettings(.about)
                            AutoUpdater.shared.check()
                        }
                    }

                    Divider()
                }
                Button("Keyboard settings…", systemImage: "keyboard") {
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
            .accessibilityLabel("More actions")
            .menuStyle(.borderlessButton)
            .menuIndicator(.hidden)
            .frame(width: 30, height: 30)
        }
        .frame(width: 30, height: 30)
        .help("More actions")
    }

    private var conversationArea: some View {
        ScrollViewReader { proxy in
            ScrollView(.vertical, showsIndicators: true) {
                LazyVStack(alignment: .leading, spacing: 14) {
                    ForEach(visibleMessages) { message in
                        LeadMessageRow(
                            message: message,
                            memory: leadMemory,
                            answer: "menubar-\(message.id)",
                            account: store.activeProfile.account,
                            leadName: leadName,
                            senderInk: primaryInk,
                            wide: false,
                            onOpenLink: { link in
                                controller.openMainWindow()
                                Task { [sender = store.sender] in
                                    guard store.still(sender) != nil else { return }
                                    await store.openLeadLink(link)
                                }
                            },
                            onOpenTask: { item, active in
                                controller.openMainWindow()
                                store.act { [sender = store.sender] in
                                    guard store.still(sender) != nil else { return }
                                    await store.openLeadTask(item, active: active)
                                }
                            }
                        )
                    }

                    if store.leadIsWorking && controller.isVisible {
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
                .environment(\.newestLeadTasks, store.menuBarTranscript.newestTasks)
                .padding(.top, 8)
                .padding(.horizontal, 16)
                .padding(.bottom, 18)
            }
            .onAppear {
                proxy.scrollTo("menubar-bottom", anchor: .bottom)
            }
            .onChange(of: visibleMessages.last?.id) { _, _ in
                withAnimation(canAnimate ? .easeOut(duration: DesignTokens.motionQuick) : nil) {
                    proxy.scrollTo("menubar-bottom", anchor: .bottom)
                }
            }
            .onChange(of: store.liveLeadTurn?.text) { _, _ in
                proxy.scrollTo("menubar-bottom", anchor: .bottom)
            }
        }
    }

    private var needsDrawer: some View {
        VStack(alignment: .leading, spacing: 6) {
            HStack {
                Text("Needs you")
                    .font(DesignTokens.typeHeadline)
                    .foregroundStyle(primaryInk)
                Spacer()
                Button("Open Toolroll") {
                    controller.openMainWindow()
                }
                .font(DesignTokens.typeCallout.weight(.medium))
                .buttonStyle(.plain)
                .foregroundStyle(primaryInk)
                .underline()
            }
            .padding(.horizontal, 4)

            ScrollView(.vertical, showsIndicators: true) {
                LazyVStack(alignment: .leading, spacing: 4) {
                    ForEach(store.turboNeeds, id: \.id) { need in
                        if let id = need.turboThreadId {
                            needRowButton(title: store.turboTitle(need), subtitle: "Allow this step?") {
                                controller.openMainWindow()
                                store.openTurboChat(id)
                            }
                        }
                    }

                    ForEach(store.waitingEverywhere) { row in
                        needRowButton(title: row.title, subtitle: row.project) {
                            controller.openMainWindow(selectingTaskId: row.id)
                        }
                        .accessibilityIdentifier("lead.task.\(row.id)")
                    }

                    if store.workRowsResponse.forYou != nil {
                        ForEach(store.otherAsks, id: \.id) { ask in
                            needRowButton(title: ask.words, subtitle: nil) {
                                controller.openMainWindow()
                                store.openAsk(ask)
                            }
                        }
                    }
                }
                .frame(maxWidth: .infinity, alignment: .leading)
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity)
        }
        .padding(10)
        .background(
            Color.primary.opacity(colorScheme == .dark ? 0.06 : 0.04),
            in: RoundedRectangle(cornerRadius: DesignTokens.Radius.card, style: .continuous)
        )
    }

    private func needRowButton(title: String, subtitle: String?, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            HStack(spacing: 8) {
                VStack(alignment: .leading, spacing: 1) {
                    Text(title)
                        .font(DesignTokens.typeCallout.weight(.medium))
                        .foregroundStyle(primaryInk)
                        .fixedSize(horizontal: false, vertical: true)
                    if let subtitle, !subtitle.isEmpty {
                        Text(subtitle)
                            .font(DesignTokens.typeFootnote)
                            .foregroundStyle(primaryInk)
                            .fixedSize(horizontal: false, vertical: true)
                    }
                }
                Spacer(minLength: 4)
                Image(systemName: "chevron.right")
                    .font(.system(size: 10, weight: .semibold))
                    .foregroundStyle(primaryInk)
            }
            .padding(.horizontal, 10)
            .padding(.vertical, 7)
            .contentShape(RoundedRectangle(cornerRadius: DesignTokens.Radius.field, style: .continuous))
        }
        .buttonStyle(.plain)
        .toolrollHoverSurface(cornerRadius: DesignTokens.Radius.field)
    }

    private var composerContainer: some View {
        VStack(alignment: .leading, spacing: 8) {
            if hasNotices {
                ViewThatFits(in: .vertical) {
                    notices.fixedSize(horizontal: false, vertical: true)
                    ScrollView { notices }.frame(height: 100)
                }
                .frame(maxHeight: 100)
            }
            composerInput
        }
    }

    private var hasNotices: Bool {
        store.pendingDroppedFolderURL != nil || !store.leadChat.canSend || store.workDraft.problem != nil
            || !store.workDraftAttachments.isEmpty || (controller.dictating && !voice.liveTranscript.isEmpty)
            || (voice.errorOwner == controller.openSessionId && voice.errorMessage != nil)
    }

    private var notices: some View {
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
                    .foregroundStyle(primaryInk)
                    .fixedSize(horizontal: false, vertical: true)
                    .padding(.horizontal, 6)
            }

            if let voiceError = voice.errorMessage, voice.errorOwner == controller.openSessionId {
                Text(verbatim: voiceError)
                    .font(.callout)
                    .foregroundStyle(primaryInk)
                    .fixedSize(horizontal: false, vertical: true)
                    .padding(.horizontal, 6)
            }

            if !store.workDraftAttachments.isEmpty {
                ComposerAttachmentStrip(attachments: store.workDraftAttachments) { removedId in
                    store.workDraftAttachments.removeAll { $0.id == removedId }
                }
                .padding(.horizontal, 4)
            }

            if controller.dictating, !voice.liveTranscript.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                Text(voice.liveTranscript)
                    .font(DesignTokens.typeCallout)
                    .foregroundStyle(primaryInk)
                    .lineLimit(3)
                    .padding(.horizontal, 12)
                    .padding(.vertical, 6)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .background(
                        Color.primary.opacity(colorScheme == .dark ? 0.07 : 0.05),
                        in: RoundedRectangle(cornerRadius: DesignTokens.Radius.card, style: .continuous)
                    )
            }
        }
    }

    private var composerInput: some View {
        VStack(spacing: 6) {
            if showShortcutTip {
                shortcutTipCard
                    .transition(.opacity.combined(with: .scale(scale: 0.98)))
            }

            if controller.dictating {
                voiceComposer
                    .transition(.opacity)
            } else {
                textComposer
                    .transition(.opacity)
            }
        }
        .padding(showShortcutTip ? 6 : 0)
        .background {
            if showShortcutTip {
                RoundedRectangle(cornerRadius: DesignTokens.Radius.card, style: .continuous)
                    .fill(ToolrollPalette.field)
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
                    .foregroundStyle(primaryInk)
                    .frame(width: 28, height: 28)
                    .contentShape(Circle())
            }
            .buttonStyle(LeadTactileButtonStyle(animate: canAnimate))
            .accessibilityLabel("Dismiss shortcut tip")

            VStack(alignment: .leading, spacing: 4) {
                HStack(spacing: 5) {
                    Text("Press")
                        .font(DesignTokens.typeCallout.weight(.semibold))
                    ForEach(controller.settings.keycapParts, id: \.self) { keycap in
                        Text(keycap)
                            .font(DesignTokens.typeFootnote.weight(.semibold))
                            .frame(minWidth: 22, minHeight: 20)
                            .padding(.horizontal, 4)
                            .background(
                                Color.primary.opacity(colorScheme == .dark ? 0.16 : 0.09),
                                in: RoundedRectangle(cornerRadius: DesignTokens.Radius.small, style: .continuous)
                            )
                    }
                    Text("to show Lead")
                        .font(DesignTokens.typeCallout.weight(.semibold))
                }
                .foregroundStyle(primaryInk)

                Button("Change shortcut") {
                    controller.openKeyboardSettings()
                }
                .buttonStyle(.plain)
                .font(DesignTokens.typeCallout)
                .foregroundStyle(primaryInk)
                .underline()
            }
            Spacer(minLength: 0)
        }
        .padding(.horizontal, 10)
        .padding(.vertical, 9)
        .background(
            Color.primary.opacity(colorScheme == .dark ? 0.08 : 0.05),
            in: RoundedRectangle(cornerRadius: DesignTokens.Radius.card, style: .continuous)
        )
    }

    private var textComposer: some View {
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
                "Message \(leadName)",
                text: $store.workDraftText,
                prompt: Text("Message \(leadName)…").foregroundColor(ToolrollPalette.seenTitle),
                axis: .vertical
            )
            .textFieldStyle(.plain)
            .font(DesignTokens.typeBody)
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
                    .foregroundStyle(primaryInk)
                    .frame(width: 28, height: 28)
                    .contentShape(Circle())
            }
            .buttonStyle(LeadTactileButtonStyle(animate: canAnimate))
            .disabled(store.activeProfile.isDemo && !controller.offscreen)
            .accessibilityIdentifier("lead.mic")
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
                .accessibilityIdentifier("lead.send")
                .accessibilityLabel(store.workDraft.problem == nil ? "Send message" : "Retry sending message")
                .help("Send (↩)")
            }
        }
        .padding(.horizontal, 8)
        .padding(.vertical, 6)
        .background {
            if !showShortcutTip {
                RoundedRectangle(cornerRadius: DesignTokens.Radius.card, style: .continuous)
                    .fill(ToolrollPalette.field)
            }
        }
    }

    private var voiceComposer: some View {
        HStack(spacing: 8) {
            Button {
                voice.cancelPanelDictation(controller.openSessionId)
            } label: {
                Image(systemName: "xmark")
                    .font(.system(size: 11.5, weight: .semibold))
                    .foregroundStyle(primaryInk)
                    .frame(width: 28, height: 28)
                    .background(Color.primary.opacity(colorScheme == .dark ? 0.12 : 0.08), in: Circle())
            }
            .buttonStyle(LeadTactileButtonStyle(animate: canAnimate))
            .accessibilityLabel("Cancel voice dictation")
            .help("Cancel dictation")

            LeadVoiceWaveformDots(level: canAnimate ? voice.audioLevel : 0, animate: canAnimate, ink: primaryInk)
                .frame(maxWidth: .infinity)
                .frame(height: 24)

            Button {
                guard voice.ownsStart(controller.openSessionId) else { return }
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

            let canSendVoice = !store.workDraft.isEmpty && !store.workDraft.isSending && (store.leadChat.canSend || store.activeProfile.isDemo)
            Button {
                guard voice.ownsStart(controller.openSessionId) else { return }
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
        .background(ToolrollPalette.field, in: RoundedRectangle(cornerRadius: DesignTokens.Radius.card))
    }

    private func startVoiceDictation() {
        guard controller.isVisible else { return }
        voice.startListening(mode: .handsFree)
    }

    private func pickAttachments() {
        let session = controller.openSessionId
        let sender = store.sender
        controller.isPresentingModalPicker = true
        let picked = ComposerPanelPicker.pickImagesOrFiles()
        controller.isPresentingModalPicker = false
        guard controller.isVisible, controller.openSessionId == session, store.still(sender) != nil else { return }
        if !picked.isEmpty {
            appendUniqueAttachments(picked, to: &store.workDraftAttachments)
        }
        composerFocused = true
    }

    private func sendMessage(setup: SendSetup? = nil) {
        guard controller.isVisible else { return }
        let trimmed = store.workDraftText.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty || !store.workDraftAttachments.isEmpty else { return }
        let send = store.submitLeadDraft(store.homeDraft, text: trimmed, project: nil, setup: setup)
        if send != nil {
            withAnimation(canAnimate ? .snappy(duration: DesignTokens.motionPage) : nil) {
                controller.showingNeeds = false
                controller.isExpanded = true
            }
        }
    }
}

private struct LeadTactileButtonStyle: ButtonStyle {
    let animate: Bool
    @State private var hovered = false

    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .scaleEffect(animate && configuration.isPressed ? 0.93 : 1.0)
            .opacity(configuration.isPressed ? 0.84 : (hovered ? 1.0 : 0.95))
            .animation(animate ? .easeOut(duration: DesignTokens.motionFast) : nil, value: configuration.isPressed)
            .onHover { hovered = $0 }
    }
}

private struct LeadCompanionAvatar: View {
    let isWorking: Bool
    let isListening: Bool
    let audioLevel: Float
    let animate: Bool

    var body: some View {
        if animate && isWorking {
            TimelineView(.animation(minimumInterval: 1.0 / 24)) { context in
                face(context.date.timeIntervalSinceReferenceDate)
            }
        } else {
            face(0)
        }
    }

    private func face(_ t: Double) -> some View {
        let pulse: CGFloat = isListening ? CGFloat(audioLevel) * 0.14 : CGFloat(sin(t * 3.4)) * 0.04
        return avatar(t, pulse: animate ? pulse : 0)
    }

    private func avatar(_ t: Double, pulse: CGFloat) -> some View {
        ZStack {
            if isListening || isWorking {
                Circle()
                    .fill(ToolrollPalette.tint.opacity(isListening ? 0.24 : 0.18))
                    .frame(width: 36 + pulse * 44, height: 36 + pulse * 44)
                    .blur(radius: 5)
            }

            Circle()
                .fill(
                    LinearGradient(
                        colors: [
                            DesignTokens.faceLead,
                            DesignTokens.statusOnNeeds,
                        ],
                        startPoint: .top,
                        endPoint: .bottom
                    )
                )
                .frame(width: 34, height: 34)
                .shadow(color: Color.black.opacity(0.28), radius: 5, y: 2)

            if isWorking {
                HStack(spacing: 3.5) {
                    ForEach(0..<3, id: \.self) { index in
                        let phase = animate ? sin(t * 5.2 - Double(index) * 0.85) : 0
                        Circle()
                            .fill(DesignTokens.statusOnFill)
                            .frame(width: 3.6, height: 3.6)
                            .offset(y: CGFloat(phase) * 2.0)
                    }
                }
            } else {
                HStack(spacing: 6) {
                    eyeView
                    eyeView
                }
                .offset(y: -0.5)
            }
        }
        .frame(width: 40, height: 40)
        .scaleEffect(1 + pulse * 0.4)
    }

    private var eyeView: some View {
        Capsule()
            .fill(isListening ? ToolrollPalette.tint : DesignTokens.statusOnFill)
            .frame(width: isListening ? 4.2 : 3.6, height: isListening ? 6.8 : 5.6)
    }
}

private struct LeadVoiceWaveformDots: View {
    let level: Float
    let animate: Bool
    let ink: Color
    private let dotCount = 26

    var body: some View {
        if animate {
            TimelineView(.animation(minimumInterval: 1.0 / 24)) { context in
                wave(context.date.timeIntervalSinceReferenceDate)
            }
        } else {
            wave(0)
        }
    }

    private func wave(_ t: Double) -> some View {
        let normalized = animate ? CGFloat(min(1, max(0.08, level))) : 0.4
        return HStack(spacing: 4) {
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
            ViewThatFits(in: .horizontal) {
                HStack { shortcutButtons }
                VStack(alignment: .leading) { shortcutButtons }
            }
            if let error = controller.registrationError {
                Label(error, systemImage: "exclamationmark.circle").foregroundStyle(ToolrollPalette.ink)
            }
        }
        .onReceive(NotificationCenter.default.publisher(for: NSWindow.didResignKeyNotification)) { _ in stopRecording() }
        .onDisappear { stopRecording() }
    }

    @ViewBuilder private var shortcutButtons: some View {
        Button(isRecording ? "Press shortcut (Esc to cancel)" : controller.settings.shortcut.displayLabel) {
            toggleRecording()
        }
        .accessibilityLabel(isRecording ? "Press shortcut, Escape to cancel" : "Change menu bar shortcut, \(controller.settings.shortcut.displayLabel)")
        if !isRecording && controller.settings.shortcut != LeadMenuBarSettings.defaultShortcut {
            Button("Reset to \(LeadMenuBarSettings.defaultShortcut.displayLabel)") {
                _ = controller.resetShortcutToDefault()
            }
        }
        Button("Preview") {
            stopRecording()
            controller.show()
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
