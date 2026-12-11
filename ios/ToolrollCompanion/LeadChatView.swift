import PhotosUI
import QuickLook
import SwiftUI
import UniformTypeIdentifiers
import ToolrollCompanionCore
import ToolrollSharedUI

/// Work and Lead, side by side.
struct RootTabs: View {
    let appState: CompanionAppState
    @Bindable var chat: LeadChatModel

    init(appState: CompanionAppState) {
        self.appState = appState
        chat = appState.leadChat
    }

    var body: some View {
        TabView(selection: $chat.tab) {
            WorkInboxView(appState: appState)
                .tabItem { Label("Work", systemImage: "tray.full") }
                .tag(RootTab.work)
            LeadChatView(appState: appState, chat: chat)
                .tabItem { Label("Lead", systemImage: "bubble.left.and.bubble.right") }
                .tag(RootTab.lead)
            RoadmapView(appState: appState)
                .tabItem { Label("Roadmap", systemImage: "rectangle.split.3x1") }
                .tag(RootTab.roadmap)
        }
        .sensoryFeedback(.selection, trigger: chat.tab)
    }
}

/// The conversation with the lead: the central thread or one task's, live replies, and a composer whose drafts wait for
/// a tap.
struct LeadChatView: View {
    let appState: CompanionAppState
    @Bindable var chat: LeadChatModel
    @State private var showThreads = false
    @State private var openTask: OpenTask?
    @State private var showOpenOnMac = false
    @State private var handoffTask: String?
    @State private var atBottom = true
    @State private var newReply = false
    @State private var showPhotos = false
    @State private var photoItems: [PhotosPickerItem] = []
    @State private var showCamera = false
    @State private var showFiles = false
    @State private var viewing: ViewerTarget?
    @State private var quickLookURL: URL?
    /// The book and thread the photo picker, camera or Files was opened for: what they return is added only there.
    @State private var attachOwner: LeadChatModel.AttachOwner?
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize

    static let handoffActivity = "dev.toolroll.ios.chat"
    private static let bottomID = "bottom"

    struct OpenTask: Identifiable {
        let id: String
    }

    struct ViewerTarget: Identifiable {
        let id: String
        let images: [PhoneChatAttachment]
    }

    /// The files Files may offer: PDFs, text, Markdown, JSON and logs.
    private static let fileTypes: [UTType] = [.pdf, .plainText, .json, .text] + [UTType(filenameExtension: "md"), UTType(filenameExtension: "log")].compactMap { $0 }

    var body: some View {
        NavigationStack {
            VStack(spacing: 0) {
                header
                content
            }
            .background(ToolrollTheme.paper.ignoresSafeArea())
            .environment(\.showsStaleData, chat.stale)
            .toolbar(.hidden, for: .navigationBar)
            .safeAreaInset(edge: .bottom) { composerArea }
        }
        .discardingLinks()
        .onAppear {
            chat.appear()
            #if DEBUG
            if chat.debugShowThreads { chat.debugShowThreads = false; showThreads = true }
            #endif
        }
        .onDisappear { chat.disappear() }
        .photosPicker(isPresented: $showPhotos, selection: $photoItems, maxSelectionCount: max(1, chat.photosLeft), matching: .images, preferredItemEncoding: .current)
        .onChange(of: photoItems) { _, items in
            guard !items.isEmpty else { return }
            photoItems = []
            let owner = attachOwner
            Task {
                var photos: [(data: Data, name: String)] = []
                for item in items {
                    if let data = try? await item.loadTransferable(type: Data.self) { photos.append((data, "photo.\(item.supportedContentTypes.first?.preferredFilenameExtension ?? "jpg")")) }
                }
                // Another Mac or thread on screen now: nothing picked for this one is added (or uploaded) there.
                guard chat.owns(owner) else { return }
                chat.addPhotos(photos)
            }
        }
        .fullScreenCover(isPresented: $showCamera) {
            CameraPicker { data in if chat.owns(attachOwner) { chat.addPhotos([(data, "photo.jpg")]) } }
                .ignoresSafeArea()
        }
        .fileImporter(isPresented: $showFiles, allowedContentTypes: Self.fileTypes, allowsMultipleSelection: true) { result in
            if case .success(let urls) = result, chat.owns(attachOwner) { chat.addFiles(urls) }
        }
        .fullScreenCover(item: $viewing) { target in
            AttachmentViewer(images: target.images, loader: chat.attachmentLoader, selection: target.id)
        }
        .quickLookPreview($quickLookURL)
        .onChange(of: chat.timeline.count) { _, _ in debugOpenAttachments() }
        .onChange(of: chat.savedAt) { _, _ in debugOpenAttachments() }
        .onChange(of: appState.connection) { _, _ in chat.connectionChanged() }
        .sensoryFeedback(.impact(weight: .light), trigger: chat.sentCount)
        .sensoryFeedback(.success, trigger: chat.firstTokenCount)
        .sensoryFeedback(.error, trigger: chat.errorCount)
        .sheet(isPresented: $showThreads) {
            ThreadSwitcher(current: chat.thread, recents: chat.recents) { thread, title in
                showThreads = false
                chat.open(thread, title: title)
            }
        }
        .sheet(item: $openTask) { target in
            NavigationStack {
                TaskDetailView(appState: appState, taskId: target.id)
                    .navigationDestination(for: Route.self) { route in
                        switch route {
                        case .task(let id): TaskDetailView(appState: appState, taskId: id)
                        case .diff(let diff): DiffFileView(appState: appState, route: diff)
                        }
                    }
                    .toolbar {
                        ToolbarItem(placement: .cancellationAction) { Button("Done") { openTask = nil } }
                    }
            }
        }
        .onChange(of: chat.thread) { _, _ in openTask = nil }
        .userActivity(Self.handoffActivity, isActive: chat.handoffURL != nil && chat.tab == .lead) { activity in
            activity.title = chat.threadTitle
            activity.webpageURL = chat.handoffURL
            activity.isEligibleForHandoff = true
            activity.isEligibleForSearch = false
            activity.isEligibleForPublicIndexing = false
        }
        .confirmationDialog("Open on your Mac", isPresented: $showOpenOnMac, titleVisibility: .visible) {
            if let url = handoffURL {
                Button("Copy link") { UIPasteboard.general.url = url }
            }
            Button("OK", role: .cancel) {}
        } message: {
            Text(handoffURL == nil
                 ? "Open Toolroll on your Mac to review this."
                 : "Your Mac shows this in its Dock as a Handoff icon. Click it to open it in Toolroll, or copy the link.")
        }
    }

    private var handoffURL: URL? {
        if let task = handoffTask { return appState.handoffURL(task: task) }
        return chat.handoffURL
    }

    // MARK: Header

    private var header: some View {
        HStack(spacing: 10) {
            Button { showThreads = true } label: {
                HStack(spacing: 6) {
                    VStack(alignment: .leading, spacing: 1) {
                        Text(chat.threadTitle)
                            .font(.title3.weight(.semibold))
                            .tracking(-0.3)
                            .foregroundStyle(ToolrollTheme.ink)
                            .lineLimit(dynamicTypeSize.isAccessibilitySize ? 3 : 1)
                        Text(subtitle)
                            .font(.footnote)
                            .foregroundStyle(ToolrollTheme.muted)
                            .lineLimit(dynamicTypeSize.isAccessibilitySize ? 3 : 1)
                    }
                    Image(systemName: "chevron.down")
                        .font(.footnote.weight(.semibold))
                        .foregroundStyle(ToolrollTheme.muted)
                        .accessibilityHidden(true)
                }
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityLabel("Conversation: \(chat.threadTitle)")
            .accessibilityValue(subtitle)
            .accessibilityHint("Shows your other conversations with the lead")
            Spacer(minLength: 8)
            if chat.handoffURL != nil {
                Button { handoffTask = nil; showOpenOnMac = true } label: { Image(systemName: "laptopcomputer") }
                    .buttonStyle(RoundIconButtonStyle())
                    .accessibilityLabel("Open on your Mac")
            }
        }
        .padding(.horizontal, 20)
        .padding(.top, 12)
        .padding(.bottom, 8)
    }

    private var subtitle: String {
        if appState.isDemoMode { return "Demo · scripted replies" }
        // With several Macs, the header names the one this conversation (and anything typed or sent here) belongs to.
        let mac = appState.hasSeveralMacs ? appState.workspaceLabel : nil
        // The banner under the header says how old the saved copy is; the header says why once.
        if chat.stale || appState.isOffline { return "Can't reach \(mac ?? "your Mac")" }
        if case .task = chat.thread { return mac.map { "\($0) · This task's conversation" } ?? "This task's conversation" }
        return mac.map { "\($0) · Your conversation with the lead" } ?? "Your conversation with the lead"
    }

    // MARK: Content

    @ViewBuilder
    private var content: some View {
        switch chat.phase {
        case .notApprover:
            EmptyChatState(symbol: "person.crop.circle.badge.questionmark", title: "Only approvers chat with the lead",
                           message: "The lead talks with approvers. Ask an approver to change your role.")
        case .unsupported:
            EmptyChatState(symbol: "arrow.down.circle", title: "Update Toolroll on your Mac",
                           message: "Update Toolroll on your Mac to talk to the lead from this \(CompanionDeviceName.current).")
        case .failed(let message) where chat.chat == nil:
            EmptyChatState(symbol: "exclamationmark.bubble", title: "Couldn't open this conversation", message: message) {
                Button("Try again") { Task { await chat.refresh() } }
                    .buttonStyle(OutlineButtonStyle(compact: true))
                    .frame(maxWidth: 200)
            }
        case .idle where chat.chat == nil, .loading where chat.chat == nil:
            if appState.isOffline || (!appState.isDemoMode && appState.connection != .connected && chat.phase == .idle) {
                EmptyChatState(symbol: "wifi.slash", title: "Can't reach your Mac",
                               message: "The conversation shows here once your Mac is back. You can write a draft now.")
            } else {
                VStack { Spacer(); ProgressView(); Spacer() }.frame(maxWidth: .infinity)
            }
        default:
            conversation
        }
    }

    private var conversation: some View {
        let items = chat.timeline
        return ScrollViewReader { proxy in
            ScrollView {
                LazyVStack(alignment: .leading, spacing: 18) {
                    if chat.stale {
                        StaleDataBanner(lastUpdated: chat.savedAt)
                    }
                    if chat.chat?.earlier == true {
                        Text("Earlier messages are on your Mac.")
                            .font(.footnote)
                            .foregroundStyle(ToolrollTheme.muted)
                            .frame(maxWidth: .infinity)
                    }
                    if items.isEmpty && chat.live == nil {
                        startHint
                    }
                    ForEach(items) { item in
                        ChatMessageRow(
                            item: item,
                            leadName: chat.chat?.leadName ?? "Lead",
                            onOpenTask: { openTask = OpenTask(id: $0) },
                            onOpenOnMac: { task in handoffTask = task; showOpenOnMac = true },
                            onRetry: { chat.retry($0) },
                            onEdit: { chat.edit($0) },
                            onRemove: { chat.remove($0) },
                            loader: chat.attachmentLoader,
                            onOpenAttachment: { open($0) },
                            canActOnCards: chat.canActOnCards,
                            actingCards: chat.actingCards,
                            onConfirmCard: { chat.confirmCard($0) },
                            onDismissCard: { chat.dismissCard($0) },
                            onApproveCard: { chat.approve($0) },
                            cardOutcomes: chat.cardOutcomes,
                            approvalAsksPasskey: chat.approvalAsksPasskey
                        )
                        .id(item.id)
                    }
                    if chat.live != nil || chat.chat?.busy == true {
                        StreamingReply(snapshot: chat.live, leadName: chat.chat?.leadName ?? "Lead")
                            .id("live")
                    }
                    Color.clear
                        .frame(height: 1)
                        .id(Self.bottomID)
                        .onAppear { atBottom = true; newReply = false }
                        .onDisappear { atBottom = false }
                }
                .padding(.horizontal, 20)
                .padding(.top, 4)
                .padding(.bottom, 12)
            }
            .defaultScrollAnchor(.bottom)
            #if DEBUG
            .onChange(of: chat.debugScrollTarget) { _, target in
                if let target { proxy.scrollTo(target, anchor: .top) }
            }
            #endif
            .sensoryFeedback(.impact(weight: .light), trigger: chat.cardTapTick)
            .sensoryFeedback(.success, trigger: chat.cardDoneTick)
            .sensoryFeedback(.error, trigger: chat.cardRefusedTick)
            .sheet(item: Binding(get: { chat.pendingApproval }, set: { if $0 == nil { chat.cancelPendingApproval() } })) { pending in
                CardApprovalSheet(pending: pending, onConfirm: { chat.confirmPendingApproval() }, onCancel: { chat.cancelPendingApproval() })
            }
            .scrollDismissesKeyboard(.interactively)
            .refreshable { await chat.refresh() }
            .overlay(alignment: .bottom) {
                if newReply && !atBottom {
                    Button {
                        scroll(proxy)
                    } label: {
                        Label("New reply", systemImage: "arrow.down")
                            .font(.subheadline.weight(.semibold))
                    }
                    .buttonStyle(PillButtonStyle(filled: true))
                    .padding(.bottom, 10)
                    .transition(reduceMotion ? .opacity : .move(edge: .bottom).combined(with: .opacity))
                    .accessibilityHint("Scrolls to the newest message")
                }
            }
            .animation(reduceMotion ? nil : .snappy(duration: 0.2), value: newReply && !atBottom)
            .onChange(of: chat.replyTick) { _, _ in
                if atBottom { scroll(proxy) } else { newReply = true }
            }
            .onChange(of: chat.thread) { _, _ in
                newReply = false
                scroll(proxy, animated: false)
            }
        }
    }

    /// Every image of the conversation, in order (the viewer swipes through them).
    private var conversationImages: [PhoneChatAttachment] {
        chat.timeline.flatMap { item -> [PhoneChatAttachment] in
            switch item {
            case .message(let message): return message.attachments.filter(\.isImage)
            case .pending(let entry): return entry.attachments.map(\.asMessageAttachment).filter(\.isImage)
            }
        }
    }

    /// An image opens full screen; a file opens in Quick Look (written to a private folder first).
    private func open(_ attachment: PhoneChatAttachment) {
        if attachment.isImage {
            viewing = ViewerTarget(id: attachment.id, images: conversationImages)
        } else {
            let owner = chat.attachOwner()
            Task {
                let url = await chat.attachmentLoader.fileURL(attachment)
                // Another Mac or thread on screen now: nothing of this file is shown or said there.
                guard chat.owns(owner) else { return }
                if let url { quickLookURL = url }
                else { chat.notice = "\(attachment.filename) couldn't be opened. Try again when your Mac is reachable." }
            }
        }
    }

    private func attach(_ source: ChatAttachSource) {
        attachOwner = chat.attachOwner()
        switch source {
        case .library: showPhotos = true
        case .camera: showCamera = true
        case .files: showFiles = true
        case .paste: chat.addPastedImages(UIPasteboard.general.images ?? [])
        }
    }

    /// DEBUG screenshots: `--lead-open-image` / `--lead-open-file` open the conversation's first image or file once.
    private func debugOpenAttachments() {
        #if DEBUG
        guard !chat.stale, chat.phase == .loaded else { return }
        let all = chat.timeline.flatMap { item -> [PhoneChatAttachment] in
            if case .message(let message) = item { return message.attachments }
            return []
        }
        if chat.debugOpenImage, let first = all.first(where: \.isImage) { chat.debugOpenImage = false; open(first) }
        if chat.debugOpenFile, let first = all.first(where: { !$0.isImage }) { chat.debugOpenFile = false; open(first) }
        #endif
    }

    private func scroll(_ proxy: ScrollViewProxy, animated: Bool = true) {
        newReply = false
        if animated && !reduceMotion {
            withAnimation(.easeOut(duration: 0.2)) { proxy.scrollTo(Self.bottomID, anchor: .bottom) }
        } else {
            proxy.scrollTo(Self.bottomID, anchor: .bottom)
        }
    }

    private var startHint: some View {
        VStack(alignment: .leading, spacing: 6) {
            Text(chat.thread == .lead ? "Ask the lead anything about your work." : "Ask the lead about this task.")
                .font(.body.weight(.medium))
                .foregroundStyle(ToolrollTheme.ink)
            Text("Anything it would change comes back to you as a proposal first.")
                .font(.subheadline)
                .foregroundStyle(ToolrollTheme.muted)
                .fixedSize(horizontal: false, vertical: true)
        }
        .padding(.top, 24)
    }

    // MARK: Composer

    @ViewBuilder
    private var composerArea: some View {
        if chat.phase != .notApprover && chat.phase != .unsupported {
            VStack(alignment: .leading, spacing: 6) {
                if let notice = chat.notice {
                    Text(notice)
                        .font(.footnote)
                        .foregroundStyle(ToolrollTheme.danger)
                        .fixedSize(horizontal: false, vertical: true)
                }
                ChatComposer(
                    text: $chat.draft,
                    canSend: chat.canSendNow,
                    caption: chat.composerCaption,
                    placeholder: chat.thread == .lead ? "Message the lead" : "Ask about this task",
                    attachments: chat.attachments,
                    canAttach: chat.canAttach,
                    photosLeft: chat.photosLeft,
                    filesLeft: chat.filesLeft,
                    onAttach: { attach($0) },
                    onRemoveAttachment: { chat.removeAttachment($0) },
                    onRetryAttachment: { chat.retryAttachment($0) },
                    onSend: { chat.send() }
                )
            }
            .padding(.horizontal, 16)
            .padding(.top, 8)
            .padding(.bottom, 8)
            .background(ToolrollTheme.paper)
        }
    }
}

/// An empty or blocked conversation: one symbol, a short title, one sentence, and at most one action.
private struct EmptyChatState<Action: View>: View {
    let symbol: String
    let title: String
    let message: String
    let action: Action

    init(symbol: String, title: String, message: String, @ViewBuilder action: () -> Action = { EmptyView() }) {
        self.symbol = symbol
        self.title = title
        self.message = message
        self.action = action()
    }

    var body: some View {
        ScrollView {
            VStack(spacing: 12) {
                Image(systemName: symbol)
                    .font(.system(size: 34, weight: .regular))
                    .foregroundStyle(ToolrollTheme.muted)
                    .accessibilityHidden(true)
                Text(title)
                    .font(.headline)
                    .foregroundStyle(ToolrollTheme.ink)
                    .multilineTextAlignment(.center)
                Text(message)
                    .font(.subheadline)
                    .foregroundStyle(ToolrollTheme.muted)
                    .multilineTextAlignment(.center)
                    .fixedSize(horizontal: false, vertical: true)
                action
            }
            .padding(.horizontal, 32)
            .padding(.top, 80)
            .frame(maxWidth: .infinity)
        }
    }
}

/// The conversations to switch between: the lead's own, then task threads opened recently.
private struct ThreadSwitcher: View {
    let current: ChatThread
    let recents: [ChatRecentThread]
    let onPick: (ChatThread, String) -> Void
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        NavigationStack {
            List {
                Section {
                    row(.lead, title: "Lead", detail: "Your conversation across all projects", symbol: "bubble.left.and.bubble.right")
                }
                if !recents.isEmpty {
                    Section("Tasks") {
                        ForEach(recents) { recent in
                            row(recent.thread, title: recent.title, detail: RelativeTime.ago(recent.openedAt), symbol: "checklist")
                        }
                    }
                } else {
                    Section {
                        Text("Open a task and tap Ask Lead to talk about it here.")
                            .font(.footnote)
                            .foregroundStyle(ToolrollTheme.muted)
                    }
                }
            }
            .scrollContentBackground(.hidden)
            .background(ToolrollTheme.paper.ignoresSafeArea())
            .navigationTitle("Conversations")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .confirmationAction) { Button("Done") { dismiss() } }
            }
        }
        .presentationDetents([.medium, .large])
    }

    private func row(_ thread: ChatThread, title: String, detail: String, symbol: String) -> some View {
        Button {
            onPick(thread, title)
        } label: {
            HStack(spacing: 12) {
                Image(systemName: symbol)
                    .foregroundStyle(ToolrollTheme.muted)
                    .frame(width: 24)
                    .accessibilityHidden(true)
                VStack(alignment: .leading, spacing: 2) {
                    Text(title).font(.body).foregroundStyle(ToolrollTheme.ink).lineLimit(2)
                    Text(detail).font(.footnote).foregroundStyle(ToolrollTheme.muted).lineLimit(1)
                }
                Spacer(minLength: 8)
                if thread == current {
                    Image(systemName: "checkmark").foregroundStyle(ToolrollTheme.ink).accessibilityHidden(true)
                }
            }
            .frame(minHeight: 44)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .listRowBackground(ToolrollTheme.surface)
        .accessibilityAddTraits(thread == current ? .isSelected : [])
    }
}

/// A task's toolbar button: opens that task's own conversation in the Lead tab.
struct AskLeadButton: View {
    let appState: CompanionAppState
    let taskId: String
    let title: String

    var body: some View {
        Button {
            appState.leadChat.open(.task(taskId), title: title)
        } label: {
            Image(systemName: "bubble.left")
        }
        .accessibilityLabel("Ask Lead")
        .accessibilityHint("Opens this task's conversation with the lead")
    }
}

/// The inbox's way into the Lead tab.
struct AskLeadEntry: View {
    let appState: CompanionAppState

    var body: some View {
        Button {
            appState.leadChat.open(.lead)
        } label: {
            HStack(spacing: 12) {
                Image(systemName: "bubble.left.and.bubble.right")
                    .foregroundStyle(ToolrollTheme.ink)
                    .accessibilityHidden(true)
                Text("Ask the lead")
                    .font(.body.weight(.medium))
                    .foregroundStyle(ToolrollTheme.ink)
                Spacer(minLength: 8)
                Image(systemName: "chevron.right")
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(ToolrollTheme.muted)
                    .accessibilityHidden(true)
            }
            .padding(.horizontal, 16)
            .frame(minHeight: 48)
            .contentShape(Rectangle())
            .card(radius: 12)
        }
        .buttonStyle(.plain)
        .accessibilityHint("Opens your conversation with the lead")
    }
}
