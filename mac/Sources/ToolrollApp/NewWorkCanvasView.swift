import enum ToolrollShared.SendSetup
import ToolrollSharedUI
import AppKit
import SwiftUI
import ToolrollCore

public struct NewWorkCanvasView: View {
    @Bindable var store: WorkbenchStore

    enum ComposeMode: String, CaseIterable, Identifiable {
        case chat = "Chat"
        case planFirst = "Plan first"
        case justCode = "Just code"
        case askLead = "Ask Lead"
        var id: String { rawValue }
    }

    @State private var mode: ComposeMode = .chat
    @State private var isWorkspaceWide: Bool = false
    @State private var isModelPickerOpen: Bool = false
    @State private var isDropTargeted: Bool = false
    @State private var isComposerDropTargeted: Bool = false
    @FocusState private var promptFocused: Bool

    public init(store: WorkbenchStore) {
        self.store = store
    }

    private var composer: ComposerDraft {
        get { store.chats.newWork }
        nonmutating set { store.chats.newWork = newValue }
    }

    private var resolvedProject: String? {
        if isWorkspaceWide { return nil }
        return store.activeProject ?? store.selectedProject ?? store.allProjects.first
    }

    private var activeProjectLabel: String {
        resolvedProject ?? "Workspace"
    }

    private var activeModelName: String {
        if mode == .askLead { return "Central Lead" }
        let key = (mode == .planFirst) ? "plan" : "build"
        if let role = store.modelsRead.roles.first(where: { $0.key == key }), !role.selectedName.isEmpty {
            return role.selectedName
        }
        return store.agentsRead.firstTask?.name ?? "Default agent"
    }

    public var body: some View {
        VStack(spacing: 0) {
            if let notice = store.notice {
                HStack(spacing: 8) {
                    Image(systemName: notice.kind == .refusal ? "xmark.circle.fill" : "info.circle")
                    Text(notice.message)
                        .font(.system(size: 12))
                        .foregroundStyle(notice.kind == .refusal ? ToolrollPalette.danger : ToolrollPalette.ink)
                    NoticeActionButton(store: store, notice: notice)
                    Spacer()
                    Button {
                        store.notice = nil
                    } label: {
                        Image(systemName: "xmark")
                            .font(.system(size: 10, weight: .semibold))
                            .foregroundStyle(ToolrollPalette.muted)
                    }
                    .buttonStyle(.plain)
                }
                .padding(.horizontal, 20)
                .padding(.vertical, 8)
                .workspaceStrip(ToolrollPalette.raised)
                HairlineDivider()
            }

            ScrollView {
                VStack(spacing: 0) {
                    Spacer(minLength: 48)

                    VStack(spacing: 16) {
                        Text(mode == .chat || mode == .askLead ? "New conversation" : "New task")
                            .font(.title2.weight(.semibold))

                        VStack(alignment: .leading, spacing: 10) {
                            if mode == .askLead {
                                LeadComposerControls(store: store, draft: \.newWork)
                                LeadSendRecovery(store: store)
                            }
                            if mode != .askLead || store.leadChat.canSend || store.activeProfile.isDemo, let problem = composer.problem {
                                Text(verbatim: problem).font(.callout).foregroundStyle(ToolrollPalette.danger)
                            }
                            if !composer.attachments.isEmpty {
                                ComposerAttachmentStrip(attachments: composer.attachments) { removedId in
                                    composer.attachments.removeAll { $0.id == removedId }
                                }
                            }

                            TextField(
                                promptPlaceholder,
                                text: store.newWorkDraft.text,
                                axis: .vertical
                            )
                            .textFieldStyle(.plain)
                            .font(.system(size: 14))
                            .foregroundStyle(ToolrollPalette.ink)
                            .lineLimit(3...8)
                            .focused($promptFocused)
                            .draftHistory(store: store, thread: "new-work", focused: promptFocused, draft: store.newWorkDraft)
                            .onSubmit {
                                submit()
                            }
                            .padding(.horizontal, 4)
                            .padding(.top, composer.attachments.isEmpty ? 4 : 0)

                            ViewThatFits(in: .horizontal) {
                                HStack(spacing: 8) {
                                    attachButton
                                    modePicker
                                    Spacer(minLength: 8)
                                    modelPickerButton
                                    sendButton
                                }

                                VStack(spacing: 8) {
                                    HStack(spacing: 8) {
                                        attachButton
                                        modePicker
                                        Spacer()
                                    }
                                    HStack {
                                        modelPickerButton
                                        Spacer()
                                        sendButton
                                    }
                                }
                            }
                        }
                        .padding(14)
                        .toolrollGlassPanel(cornerRadius: 18, interactive: true)
                        .overlay(
                            RoundedRectangle(cornerRadius: 18, style: .continuous)
                                .strokeBorder(
                                    isComposerDropTargeted ? ToolrollPalette.live : Color.clear,
                                    style: StrokeStyle(lineWidth: 1.5, dash: [5, 4])
                                )
                        )
                        .shadow(color: Color.black.opacity(0.24), radius: 14, y: 4)
                        .onComposerPaste(isActive: !store.activeProfile.isDemo && promptFocused) { incoming in
                            appendUniqueAttachments(incoming, to: &composer.attachments)
                        }
                        .onDrop(of: store.activeProfile.isDemo ? [] : ComposerDropHelper.acceptedTypes, isTargeted: $isComposerDropTargeted) { providers in
                            let box = store.newWorkDraft
                            return ComposerDropHelper.handleDrop(providers: providers) { incoming in
                                appendUniqueAttachments(incoming, to: &box.wrappedValue.attachments)
                            }
                        }
                        .disabled(composer.isSending)

                        HStack(spacing: 10) {
                            projectFolderMenu
                                .disabled(composer.isSending)
                            Spacer(minLength: 8)
                            if mode == .planFirst || mode == .justCode {
                                Text(mode == .planFirst ? "Review the plan before building" : "Build immediately in a separate worktree")
                                    .font(.callout)
                                    .foregroundStyle(.secondary)
                            }
                        }
                        .padding(.horizontal, 4)

                        if let waiting = store.needsRows.first {
                            needsYouResumeCard(waiting)
                                .padding(.top, 4)
                        } else if let running = store.runningRows.first {
                            Button {
                                Task { await store.selectTask(running.id) }
                            } label: {
                                StatusChip(tone: .running, label: "\(store.runningRows.count) running")
                            }
                            .buttonStyle(.plain)
                        }

                        launchEntryPointsStrip
                            .padding(.top, 6)
                    }
                    .frame(maxWidth: 620)
                    .padding(.horizontal, 28)

                    Spacer(minLength: 60)
                }
                .frame(maxWidth: .infinity, minHeight: 480)
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .background(ToolrollPalette.ground)
        .overlay {
            if isDropTargeted {
                RoundedRectangle(cornerRadius: 12, style: .continuous)
                    .strokeBorder(ToolrollPalette.live, style: StrokeStyle(lineWidth: 2, dash: [6, 4]))
                    .background(ToolrollPalette.live.opacity(0.06), in: RoundedRectangle(cornerRadius: 12))
                    .overlay {
                        VStack(spacing: 6) {
                            Image(systemName: "folder.badge.plus")
                                .font(.system(size: 24))
                                .foregroundStyle(ToolrollPalette.live)
                            Text("Drop folder to add & switch project")
                                .font(.system(size: 13, weight: .semibold))
                                .foregroundStyle(ToolrollPalette.ink)
                        }
                        .padding(.horizontal, 18)
                        .padding(.vertical, 12)
                        .toolrollGlassPanel(cornerRadius: 12)
                    }
                    .padding(10)
            }
        }
        .onDrop(of: [.fileURL], isTargeted: $isDropTargeted) { providers in
            guard !store.activeProfile.isDemo else { return false }
            let sender = store.sender
            for provider in providers {
                _ = provider.loadObject(ofClass: URL.self) { url, _ in
                    guard let url, url.hasDirectoryPath else { return }
                    Task { @MainActor in
                        isWorkspaceWide = false
                        await store.addLocalProject(path: url.path, from: sender)
                    }
                }
            }
            return true
        }
        .onAppear {
            if store.activeProject == nil {
                store.activeProject = store.selectedProject ?? store.allProjects.first
            }
            if let draft = store.pendingComposerDraft, !draft.isEmpty {
                composer.text = draft
                store.pendingComposerDraft = nil
            }
            promptFocused = true
        }
        .onChange(of: store.pendingComposerDraft) { _, draft in
            if let draft, !draft.isEmpty {
                composer.text = draft
                store.pendingComposerDraft = nil
                promptFocused = true
            }
        }
    }

    private var promptPlaceholder: String {
        switch mode {
        case .chat:
            return "Chat interactively with \(store.defaultChatProvider.displayName) in \(activeProjectLabel)…"
        case .planFirst:
            return "Describe the outcome, constraints, or visual change to plan…"
        case .justCode:
            return "Describe the change to build straight in an isolated worktree…"
        case .askLead:
            return "Ask Lead to coordinate across repos, review work, or restyle your workspace…"
        }
    }

    private var modePicker: some View {
        Picker("Mode", selection: $mode) {
            ForEach(ComposeMode.allCases) { item in Text(item.rawValue).tag(item) }
        }
        .labelsHidden()
        .pickerStyle(.segmented)
        .fixedSize()
    }

    @ViewBuilder
    private var modelPickerButton: some View {
        if mode == .chat {
            ChatModelMenu(store: store)
        } else {
            rolePickerButton
        }
    }

    private var rolePickerButton: some View {
        Button {
            isModelPickerOpen.toggle()
        } label: {
            HStack(spacing: 5) {
                if mode == .askLead {
                    ToolrollBrandMark(height: 20)
                } else if let id = store.modelsRead.roles.first(where: { $0.key == (mode == .planFirst ? "plan" : "build") })?.providerID {
                    ProviderBrandGlyph(provider: id, size: 20)
                }
                Text(activeModelName)
                    .font(.system(size: 11.5, weight: .medium))
                    .lineLimit(1)
                    .truncationMode(.middle)
                Image(systemName: "chevron.down")
                    .font(.system(size: 7.5, weight: .semibold))
            }
            .foregroundStyle(ToolrollPalette.ink)
            .padding(.horizontal, 9)
            .frame(height: 26)
            .frame(maxWidth: 175)
        }
        .buttonStyle(.plain)
        .fixedSize()
        .popover(isPresented: $isModelPickerOpen, arrowEdge: .top) {
            ModelPickerPopover(
                store: store,
                initialRoleKey: mode == .planFirst ? "plan" : "build",
                onDismiss: { isModelPickerOpen = false }
            )
        }
    }

    private var attachButton: some View {
        ComposerAttachMenuButton(
            demoMode: store.activeProfile.isDemo,
            compact: false,
            onAddAttachments: { incoming in
                appendUniqueAttachments(incoming, to: &composer.attachments)
            },
            onNoClipboardImage: {
                store.notice = WorkbenchNotice(kind: .info, message: "No image found on the clipboard — copy a screenshot (⌘⌃⇧4) or image first.")
            }
        )
    }

    private var canSubmit: Bool {
        !composer.isSending && !composer.isEmpty && (mode != .askLead || store.leadChat.canSend || store.activeProfile.isDemo)
    }

    private var sendButton: some View {
        Button {
            submit()
        } label: {
            Image(systemName: "arrow.up")
                .font(.system(size: 12, weight: .bold))
                .foregroundStyle(ToolrollPalette.inverseInk)
                .frame(width: 28, height: 28)
                .background(
                    canSubmit
                        ? ToolrollPalette.ink
                        : ToolrollPalette.muted.opacity(0.32),
                    in: Circle()
                )
        }
        .buttonStyle(.plain)
        .accessibilityLabel(composer.isSending ? "Sending" : composer.problem == nil ? "Send" : "Retry")
        .sendSetupMenu(mode == .chat ? nil : { submit(setup: $0) })
        .disabled(!canSubmit)
    }

    private var projectFolderMenu: some View {
        Menu {
            Section("Switch Project") {
                ForEach(store.allProjects, id: \.self) { proj in
                    Button {
                        isWorkspaceWide = false
                        store.activeProject = proj
                    } label: {
                        HStack {
                            Text(proj)
                            if !isWorkspaceWide && resolvedProject == proj {
                                Image(systemName: "checkmark")
                            }
                        }
                    }
                }
                Button {
                    isWorkspaceWide = true
                } label: {
                    HStack {
                        Text("Workspace-wide")
                        if isWorkspaceWide {
                            Image(systemName: "checkmark")
                        }
                    }
                }
            }

            if !store.unconnectedGitRepos.isEmpty {
                Section("Discovered Git Repos") {
                    ForEach(store.unconnectedGitRepos.prefix(12)) { repo in
                        Button {
                            isWorkspaceWide = false
                            Task { [sender = store.sender] in await store.addLocalProject(path: repo.path, from: sender) }
                        } label: {
                            Text(repo.branch.map { "\(repo.name) (\($0))" } ?? repo.name)
                        }
                    }
                }
            }

            Divider()

            Button("Add Local Folder…") {
                isWorkspaceWide = false
                store.pickAndAddLocalFolder()
            }

            if let proj = resolvedProject, let path = store.localFolderPath(for: proj) {
                Button("Reveal \(proj) in Finder") {
                    NSWorkspace.shared.selectFile(nil, inFileViewerRootedAtPath: path)
                }
            }
        } label: {
            HStack(spacing: 5) {
                Image(systemName: isWorkspaceWide ? "square.grid.2x2" : "folder")
                    .font(.system(size: 11))
                Text(activeProjectLabel)
                    .font(.system(size: 11.5, weight: .medium))
                    .lineLimit(1)
                Image(systemName: "chevron.up.chevron.down")
                    .font(.system(size: 8.5, weight: .semibold))
                    .foregroundStyle(ToolrollPalette.secondary(0.8))
            }
            .foregroundStyle(ToolrollPalette.ink.opacity(0.88))
            .padding(.horizontal, 9)
            .padding(.vertical, 5)
            .toolrollHoverSurface(cornerRadius: 6)
            .overlay(
                RoundedRectangle(cornerRadius: 6, style: .continuous)
                    .strokeBorder(ToolrollPalette.line, lineWidth: 1)
            )
        }
        .menuStyle(.borderlessButton)
        .menuIndicator(.hidden)
        .fixedSize()
        .help("Switch active project or add a local folder (⌘⇧O)")
    }

    private func needsYouResumeCard(_ row: WorkRow) -> some View {
        Button {
            Task { await store.selectTask(row.id) }
        } label: {
            HStack(spacing: 10) {
                StatusGlyph(tone: row.displayTone)

                VStack(alignment: .leading, spacing: 2) {
                    HStack(spacing: 6) {
                        Text(row.word.isEmpty ? "Needs approval" : row.word)
                            .font(.system(size: 10.5, weight: .semibold))
                            .foregroundStyle(ToolrollPalette.ink.opacity(0.85))
                        if let proj = row.project, !proj.isEmpty {
                            Text("· \(proj)")
                                .font(.system(size: 10.5))
                                .foregroundStyle(ToolrollPalette.muted)
                        }
                    }
                    Text(row.title)
                        .font(.system(size: 12.5, weight: .medium))
                        .foregroundStyle(ToolrollPalette.ink)
                        .lineLimit(1)
                        .truncationMode(.tail)
                }

                Spacer(minLength: 8)

                HStack(spacing: 4) {
                    Text("Review")
                        .font(.system(size: 11.5, weight: .semibold))
                    Image(systemName: "arrow.right")
                        .font(.system(size: 10, weight: .semibold))
                }
                .foregroundStyle(Color.accentColor)
            }
            .padding(.horizontal, 4)
            .padding(.vertical, 8)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
    }

    private var launchEntryPointsStrip: some View {
        ViewThatFits(in: .horizontal) {
            ToolrollGlassGroup(spacing: 8) {
                canvasEntryPill(compact: false)
                terminalEntryMenu(compact: false)
                leadEntryPill(compact: false)
            }

            ToolrollGlassGroup(spacing: 6) {
                canvasEntryPill(compact: true)
                terminalEntryMenu(compact: true)
                leadEntryPill(compact: true)
            }
        }
    }

    private func canvasEntryPill(compact: Bool) -> some View {
        Button {
            if let proj = resolvedProject {
                store.activeProject = proj
            }
            store.workspaceMode = .canvas
        } label: {
            HStack(spacing: 6) {
                Image(systemName: "macwindow.on.rectangle")
                    .font(.system(size: 11.5))
                    .foregroundStyle(ToolrollPalette.live)
                Text(compact ? "Canvas" : "Visual Canvas")
                    .font(.system(size: 12, weight: .medium))
                    .foregroundStyle(ToolrollPalette.ink)
                    .lineLimit(1)
                    .fixedSize(horizontal: true, vertical: false)
                if !compact {
                    Text("⌘3")
                        .font(.system(size: 10))
                        .foregroundStyle(ToolrollPalette.muted)
                }
            }
            .padding(.horizontal, 12)
            .frame(height: 32)
            .contentShape(Capsule())
        }
        .buttonStyle(.plain)
        .toolrollGlassCapsule(interactive: true)
        .fixedSize()
        .help("Inspect live screens, tweak elements, and pin UI tasks for \(activeProjectLabel)")
    }

    private func terminalEntryMenu(compact: Bool) -> some View {
        Button {
            store.openNewTerminal(project: resolvedProject)
        } label: {
            HStack(spacing: 6) {
                Image(systemName: "terminal")
                    .font(.system(size: 11.5))
                    .foregroundStyle(ToolrollPalette.muted)
                Text(compact ? "Terminal" : "New terminal").lineLimit(1).fixedSize()
            }
        }
        .buttonStyle(.borderless)
        .disabled(!store.supportsProjectTerminals)
        .help("New terminal")
    }

    private func leadEntryPill(compact: Bool) -> some View {
        Button {
            store.isInspectorVisible = true
            store.inspectorTab = .lead
        } label: {
            HStack(spacing: 6) {
                Image(systemName: "text.bubble")
                    .font(.system(size: 11.5))
                    .foregroundStyle(ToolrollPalette.muted)
                Text(compact ? "Lead" : "Ask Lead")
                    .font(.system(size: 12, weight: .medium))
                    .foregroundStyle(ToolrollPalette.ink)
                    .lineLimit(1)
                    .fixedSize(horizontal: true, vertical: false)
                if !compact {
                    Text("⌘L")
                        .font(.system(size: 10))
                        .foregroundStyle(ToolrollPalette.muted)
                }
            }
            .padding(.horizontal, 12)
            .frame(height: 32)
            .contentShape(Capsule())
        }
        .buttonStyle(.plain)
        .toolrollGlassCapsule(interactive: true)
        .fixedSize()
        .help("Open Central Lead to coordinate across repos or customize your workspace (⌘L)")
    }

    private func submit(setup: SendSetup? = nil) {
        guard canSubmit else { return }
        let project = resolvedProject
        switch mode {
        case .chat:
            let draft = store.newWorkDraft, sender = store.sender
            guard let sent = draft.wrappedValue.begin(destination: store.chatDestination(project)) else { return }
            Task {
                draft.wrappedValue.finish(sent, await store.startChatThread(prompt: sent.text, project: project, attachments: sent.attachments, requestID: sent.key, from: sender))
            }
        case .askLead:
            store.isInspectorVisible = true
            store.inspectorTab = .lead
            store.submitLeadDraft(store.newWorkDraft, project: project, setup: setup)
        case .planFirst, .justCode:
            store.submitTaskDraft(store.newWorkDraft, project: project, planFirst: mode == .planFirst && (setup == nil || setup == .automatic), setup: setup)
        }
    }
}
