import enum ToolrollShared.SendSetup
import ToolrollSharedUI
import AppKit
import SwiftUI
import ToolrollCore

public struct NewWorkCanvasView: View {
    @Bindable var store: WorkbenchStore

    enum ComposeMode: String, CaseIterable, Identifiable {
        case chat = "Thread"
        case lead = "Lead"
        case crew = "Swarm"
        case workflow = "Workflow"
        case task = "Task"

        var id: String { rawValue }

        var icon: String {
            switch self {
            case .chat: "bubble.left.and.text.bubble.right"
            case .lead: "sparkles"
            case .crew: "person.3"
            case .workflow: "list.bullet.indent"
            case .task: "checkmark.circle"
            }
        }

        var subtitle: String {
            switch self {
            case .chat: "Start a regular interactive chat thread in this project."
            case .lead: "Coordinate work across repos or let Lead pick the best setup."
            case .crew: "Drafted multi-agent steps with agents collaborating as a swarm."
            case .workflow: "Run a saved project workflow or draft custom steps."
            case .task: "Plan before building in an isolated worktree."
            }
        }
    }

    @AppStorage("toolroll.mac.newWorkMode") private var storedModeRaw: String = ComposeMode.chat.rawValue
    private var mode: ComposeMode {
        get { ComposeMode(rawValue: storedModeRaw) ?? .chat }
        nonmutating set { storedModeRaw = newValue.rawValue }
    }
    @State private var isWorkspaceWide: Bool = false
    @State private var isModelPickerOpen: Bool = false
    @State private var isDropTargeted: Bool = false
    @State private var isComposerDropTargeted: Bool = false
    @State private var workflows = TaskWorkflowSelection()
    @FocusState private var promptFocused: Bool
    @State private var slashIndex: Int = 0
    @State private var slashDismissed: String? = nil
    @State private var swarmRoster = SwarmRoster()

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

    private var workflowProject: String? {
        store.resolvedProjectPath(for: resolvedProject) ?? resolvedProject
    }

    private var activeProjectLabel: String {
        resolvedProject ?? "Workspace"
    }

    private var activeModelName: String {
        if mode == .lead || mode == .crew { return store.leadChat.leadName }
        let key = (mode == .task || mode == .workflow) ? "plan" : "build"
        if let role = store.modelsRead.roles.first(where: { $0.key == key }), !role.selectedName.isEmpty {
            return role.selectedName
        }
        return store.agentsRead.firstTask?.name ?? "Default agent"
    }

    public var body: some View {
        VStack(spacing: 0) {
            if let notice = store.notice {
                WorkbenchNoticeBanner(store: store, notice: notice)
                HairlineDivider()
            }

            ScrollView {
                VStack(spacing: 0) {
                    Spacer(minLength: 48)

                    VStack(spacing: 16) {
                        Text(mode == .chat ? "New thread" : mode == .crew ? "New swarm" : mode == .workflow ? "New workflow" : "New work")
                            .font(.title2.weight(.semibold))
                            .foregroundStyle(ToolrollPalette.ink)

                        if !newWorkSlashMatches.isEmpty {
                            SlashCommandMenu(
                                items: newWorkSlashMatches,
                                selectedIndex: slashIndex,
                                onSelect: { applyNewWorkSlashCommand($0) },
                                onDismiss: { slashDismissed = composer.text }
                            )
                            .transition(.opacity.combined(with: .move(edge: .bottom)))
                        }

                        VStack(alignment: .leading, spacing: 12) {
                            if mode == .lead || mode == .crew {
                                LeadSendRecovery(store: store)
                            }
                            if (mode != .lead && mode != .crew) || store.leadChat.canSend || store.activeProfile.isDemo, let problem = composer.problem {
                                Text(verbatim: problem).font(.callout).foregroundStyle(ToolrollPalette.danger)
                            }
                            if !composer.attachments.isEmpty {
                                ComposerAttachmentStrip(attachments: composer.attachments) { removedId in
                                    composer.attachments.removeAll { $0.id == removedId }
                                }
                            }

                            ZStack(alignment: .topLeading) {
                                if composer.text.isEmpty {
                                    Text(promptPlaceholder)
                                        .font(.system(size: 14))
                                        .foregroundStyle(ToolrollPalette.muted.opacity(0.8))
                                        .padding(.horizontal, 5)
                                        .padding(.top, composer.attachments.isEmpty ? 4 : 0)
                                        .allowsHitTesting(false)
                                }
                                TextField(
                                    "",
                                    text: store.newWorkDraft.text,
                                    axis: .vertical
                                )
                                .textFieldStyle(.plain)
                                .font(.system(size: 14))
                                .foregroundStyle(ToolrollPalette.ink)
                                .lineLimit(3...8)
                                .focused($promptFocused)
                                .accessibilityLabel(promptPlaceholder)
                                .draftHistory(store: store, thread: "new-work", focused: promptFocused, draft: store.newWorkDraft)
                                .onChange(of: composer.text) { _, next in
                                    slashIndex = 0
                                    if next != slashDismissed { slashDismissed = nil }
                                }
                                .onKeyPress(.downArrow) {
                                    guard !newWorkSlashMatches.isEmpty else { return .ignored }
                                    slashIndex = (slashIndex + 1) % newWorkSlashMatches.count
                                    return .handled
                                }
                                .onKeyPress(.upArrow) {
                                    guard !newWorkSlashMatches.isEmpty else { return .ignored }
                                    slashIndex = (slashIndex - 1 + newWorkSlashMatches.count) % newWorkSlashMatches.count
                                    return .handled
                                }
                                .onKeyPress(.tab) {
                                    guard !newWorkSlashMatches.isEmpty else { return .ignored }
                                    let safe = max(0, min(slashIndex, newWorkSlashMatches.count - 1))
                                    applyNewWorkSlashCommand(newWorkSlashMatches[safe])
                                    return .handled
                                }
                                .onKeyPress(.escape) {
                                    guard !newWorkSlashMatches.isEmpty else { return .ignored }
                                    slashDismissed = composer.text
                                    return .handled
                                }
                                .onSubmit {
                                    if !newWorkSlashMatches.isEmpty {
                                        let safe = max(0, min(slashIndex, newWorkSlashMatches.count - 1))
                                        applyNewWorkSlashCommand(newWorkSlashMatches[safe])
                                    } else {
                                        submit()
                                    }
                                }
                                .padding(.horizontal, 4)
                                .padding(.top, composer.attachments.isEmpty ? 4 : 0)
                            }

                            if mode == .workflow, let project = workflowProject {
                                TaskWorkflowField(workflows, project: project, source: store.taskSource, customize: nil)
                                    .task(id: project) { await workflows.load(store.taskSource, project: project) }
                            }

                            ScrollView(.horizontal, showsIndicators: false) {
                                HStack(spacing: 6) {
                                    ForEach(ComposeMode.allCases) { item in
                                        let selected = mode == item
                                        Button {
                                            mode = item
                                        } label: {
                                            HStack(spacing: 5) {
                                                Image(systemName: item.icon)
                                                    .font(.system(size: 11, weight: .medium))
                                                    .foregroundStyle(selected ? ToolrollPalette.tint : ToolrollPalette.muted)
                                                Text(item.rawValue)
                                                    .font(.system(size: 12, weight: selected ? .semibold : .medium))
                                                    .foregroundStyle(selected ? ToolrollPalette.ink : ToolrollPalette.muted)
                                                    .lineLimit(1)
                                            }
                                            .padding(.horizontal, 10)
                                            .frame(height: 28)
                                            .background(
                                                selected ? ToolrollPalette.tint.opacity(0.14) : ToolrollPalette.field,
                                                in: RoundedRectangle(cornerRadius: DesignTokens.radiusMd, style: .continuous)
                                            )
                                            .overlay {
                                                RoundedRectangle(cornerRadius: DesignTokens.radiusMd, style: .continuous)
                                                    .strokeBorder(
                                                        selected ? ToolrollPalette.tint.opacity(0.55) : ToolrollPalette.line.opacity(0.45),
                                                        lineWidth: selected ? 1 : 0.75
                                                    )
                                            }
                                            .contentShape(Rectangle())
                                        }
                                        .buttonStyle(.plain)
                                        .accessibilityAddTraits(selected ? .isSelected : [])
                                    }
                                }
                            }

                            HStack(spacing: 8) {
                                attachButton
                                Spacer(minLength: 8)
                                modelPickerButton
                                sendButton
                            }
                        }
                        .padding(14)
                        .toolrollGlassPanel(cornerRadius: 18, interactive: true)
                        .overlay(
                            RoundedRectangle(cornerRadius: 18, style: .continuous)
                                .strokeBorder(
                                    isComposerDropTargeted ? ToolrollPalette.live : Color.primary.opacity(0.12),
                                    style: isComposerDropTargeted ? StrokeStyle(lineWidth: 1.5, dash: [5, 4]) : StrokeStyle(lineWidth: 0.75)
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
                            Text(mode.subtitle)
                                .font(.callout)
                                .foregroundStyle(ToolrollPalette.muted)
                                .lineLimit(1)
                                .truncationMode(.tail)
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
                    .frame(maxWidth: 640)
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
        case .task:
            return "Describe the outcome, constraints, or visual change to plan…"
        case .workflow:
            return "Describe what this workflow should accomplish…"
        case .crew:
            return "Describe the research or build work for a multi-agent swarm…"
        case .lead:
            return "Ask Lead to coordinate work, launch a swarm, or review across repos…"
        }
    }

    @ViewBuilder
    private var modelPickerButton: some View {
        if mode == .chat {
            ChatModelMenu(store: store)
        } else if mode == .crew {
            MacSwarmRosterChip(store: store, roster: $swarmRoster)
        } else if mode == .lead, store.modelsRead.canChange {
            let scope = store.activeProfile.isDemo ? "installation" : (workflowProject ?? "installation")
            MacLeadModel(store: store, scope: scope, onDemand: true).equatable().id(scope).id(store.accountMark)
        } else {
            rolePickerButton
        }
    }

    private var rolePickerButton: some View {
        Button {
            isModelPickerOpen.toggle()
        } label: {
            HStack(spacing: 5) {
                if let id = store.modelsRead.roles.first(where: { $0.key == "plan" })?.providerID {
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
        .popover(isPresented: $isModelPickerOpen, attachmentAnchor: .rect(.bounds), arrowEdge: .bottom) {
            ModelPickerPopover(
                store: store,
                initialRoleKey: "plan",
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
        if composer.isSending || composer.isEmpty { return false }
        if (mode == .lead || mode == .crew) && !store.leadChat.canSend && !store.activeProfile.isDemo { return false }
        return true
    }

    private var sendButton: some View {
        Button {
            submit()
        } label: {
            Image(systemName: "arrow.up")
                .font(.system(size: 12, weight: .bold))
                .foregroundStyle(canSubmit ? ToolrollPalette.onTint : ToolrollPalette.muted)
                .frame(width: 28, height: 28)
                .background(
                    canSubmit
                        ? ToolrollPalette.tint
                        : ToolrollPalette.raised,
                    in: Circle()
                )
        }
        .buttonStyle(.plain)
        .accessibilityLabel(composer.isSending ? "Sending" : composer.problem == nil ? "Send" : "Retry")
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
                .foregroundStyle(ToolrollPalette.tint)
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
                Text(compact ? "Terminal" : "New terminal")
                    .font(.system(size: 12, weight: .medium))
                    .foregroundStyle(ToolrollPalette.ink)
                    .lineLimit(1)
                    .fixedSize(horizontal: true, vertical: false)
            }
            .padding(.horizontal, 12)
            .frame(height: 32)
            .contentShape(Capsule())
        }
        .buttonStyle(.plain)
        .toolrollGlassCapsule(interactive: true)
        .fixedSize()
        .disabled(!store.supportsProjectTerminals)
        .help("Open a new terminal in \(activeProjectLabel)")
    }

    private func leadEntryPill(compact: Bool) -> some View {
        Button {
            store.openLeadCanvas()
        } label: {
            HStack(spacing: 6) {
                Image(systemName: "sparkles")
                    .font(.system(size: 11.5))
                    .foregroundStyle(ToolrollPalette.muted)
                Text(compact ? "Lead" : "Open Lead")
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
        .help("Open Lead conversation (⌘L)")
    }

    private var newWorkSlashMatches: [SlashCommandItem] {
        guard slashDismissed != composer.text,
              let q = SlashCommandItem.query(in: composer.text) else { return [] }
        return SlashCommandItem.filter(SlashCommandItem.homeCommands(includeWorkspace: true), query: q)
    }

    private func applyNewWorkSlashCommand(_ item: SlashCommandItem) {
        slashDismissed = nil
        slashIndex = 0
        switch item.name {
        case "terminal":
            composer.text = ""
            if !store.isBottomTerminalOpen { store.toggleBottomTerminal() }
        case "canvas":
            composer.text = ""
            store.openCanvas(for: resolvedProject)
        case "agents":
            composer.text = ""
            store.openLiveFleet()
        case "settings":
            composer.text = ""
            ToolrollWindowCoordinator.shared.openSettingsWindow?()
        case "new":
            composer.text = ""
            store.isNewTaskSheetOpen = true
        case "swarm":
            mode = .crew
            composer.text = ""
            promptFocused = true
        case "goal", "task":
            mode = .task
            composer.text = ""
            promptFocused = true
        case "workflow":
            mode = .workflow
            composer.text = ""
            promptFocused = true
        case "chat":
            mode = .chat
            composer.text = ""
            promptFocused = true
        default:
            composer.text = "/\(item.name) "
            promptFocused = true
        }
    }

    private func submit(setup: SendSetup? = nil) {
        let raw = composer.text.trimmingCharacters(in: .whitespacesAndNewlines)
        if raw.hasPrefix("/") {
            let parts = raw.dropFirst().split(maxSplits: 1, whereSeparator: \.isWhitespace)
            let cmd = parts.first.map { String($0).lowercased() } ?? ""
            let rest = parts.count > 1 ? String(parts[1]).trimmingCharacters(in: .whitespacesAndNewlines) : ""
            switch cmd {
            case "terminal", "canvas", "agents", "settings", "new":
                applyNewWorkSlashCommand(SlashCommandItem(name: cmd, description: "", kind: .workspace))
                return
            case "swarm":
                mode = .crew
                composer.text = rest
                if rest.isEmpty { promptFocused = true; return }
            case "goal", "task":
                mode = .task
                composer.text = rest
                if rest.isEmpty { promptFocused = true; return }
            case "workflow":
                mode = .workflow
                composer.text = rest
                if rest.isEmpty { promptFocused = true; return }
            case "chat":
                mode = .chat
                composer.text = rest
                if rest.isEmpty { promptFocused = true; return }
            default:
                break
            }
        }
        guard canSubmit else { return }
        let project = resolvedProject
        switch mode {
        case .chat:
            let draft = store.newWorkDraft, sender = store.sender
            guard let sent = draft.wrappedValue.begin(destination: store.chatDestination(project)) else { return }
            Task {
                draft.wrappedValue.finish(sent, await store.startChatThread(prompt: sent.text, project: project, attachments: sent.attachments, requestID: sent.key, from: sender))
            }
        case .lead:
            store.openLeadCanvas()
            store.submitLeadDraft(store.newWorkDraft, project: project, setup: setup)
        case .crew:
            if let directive = swarmRoster.promptDirective(), !store.chats.newWork.text.contains(directive) {
                store.chats.newWork.text = "\(directive)\n\n\(store.chats.newWork.text)"
            }
            store.openLeadCanvas()
            store.submitLeadDraft(store.newWorkDraft, project: project, setup: setup ?? .both)
        case .workflow:
            let preset = workflows.ready(workflowProject) ? workflows.preset : nil
            store.submitTaskDraft(store.newWorkDraft, project: workflowProject ?? project, planFirst: false, preset: preset, setup: preset == nil ? (setup ?? .drafted) : setup)
        case .task:
            store.submitTaskDraft(store.newWorkDraft, project: project, planFirst: true, setup: setup)
        }
    }
}
