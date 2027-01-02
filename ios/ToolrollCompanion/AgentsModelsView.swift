import ToolrollShared
import ToolrollSharedUI
import SwiftUI
import ToolrollCompanionCore

// The Lead thread list and Settings share the same scope and model controls. Only the conversation picker switches threads.
struct AgentsModelsView: View {
    let appState: CompanionAppState
    let chat: LeadChatModel?
    let leadOnly: Bool
    let focus: String?
    @Environment(\.dismiss) private var dismiss
    @State private var project: String
    @State private var settings: AgentSettings?
    @State private var loadedPairing: String?
    @State private var editing: AgentSettings.Choice?
    @State private var problem: String?
    @State private var checking = false
    @State private var showSetup = false
    /// Told before a pick here changes the conversation behind this page.
    private let onPick: ((ChatThread) -> Void)?
    @State private var didJump = false
    @State private var modelQuery: String
    @State private var resettingLead = false
    @State private var signingIn: AgentSettings.Agent?

    init(appState: CompanionAppState, chat: LeadChatModel? = nil, project: String = "all", leadOnly: Bool = false, focus: String? = nil, modelQuery: String = "", onPick: ((ChatThread) -> Void)? = nil) {
        self.onPick = onPick
        self.appState = appState
        self.chat = chat
        self.leadOnly = leadOnly || chat != nil
        self.focus = focus
        _modelQuery = State(initialValue: modelQuery)
        if case .project(let id) = chat?.thread {
            _project = State(initialValue: id)
        } else {
            _project = State(initialValue: project)
        }
    }

    var body: some View {
        ScrollViewReader { proxy in
            content
                .onChange(of: settings?.project) { _, _ in
                    guard !didJump, let focus, let settings else { return }
                    didJump = true
                    if settings.canChange || (appState.isDemoMode && focus == "lead"), let role = settings.roles.first(where: { $0.role == focus }) {
                        if focus == "lead", chat == nil, settings.offersLeadEffort, modelQuery.isEmpty {
                            proxy.scrollTo(focus, anchor: .center)
                        } else {
                            editing = role
                        }
                    } else if settings.canChange && (focus == "add" || focus.hasPrefix("install-")) {
                        showSetup = true
                    } else {
                        proxy.scrollTo(focus, anchor: .center)
                    }
                }
        }
        .phoneTitle(focus == "check" ? "Agent status" : leadOnly ? "Lead" : "Agents & Models")
        .navigationBarTitleDisplayMode(.inline)
        .task(id: [appState.chatScope, project, String(appState.leadSettingsRevision)]) {
            if loadedPairing != appState.chatScope, settings != nil {
                editing = nil
                signingIn = nil
                settings = nil
                showSetup = false
                if project != "all" { project = "all"; return }
            }
            await load()
        }
        .navigationDestination(isPresented: $showSetup) {
            if let settings, loadedPairing == appState.chatScope, settings.project == project { setup(settings) }
        }
        .onChange(of: editing?.id) { _, id in if id == nil { modelQuery = "" } }
        .sheet(item: $signingIn) { agent in
            if loadedPairing == appState.chatScope, settings?.project == project {
                AgentSignInView(appState: appState, provider: agent.id, name: agent.name) { Task { await load(check: true) } }
            }
        }
        .sheet(item: $editing) { choice in
            if let settings, loadedPairing == appState.chatScope {
                ModelList(appState: appState, settings: settings, choice: choice, pairing: loadedPairing, saved: { [loadedPairing] updated in
                    guard loadedPairing == appState.chatScope, updated.project == project else { return }
                    self.settings = updated
                }, addProvider: { editing = nil; showSetup = true }, search: modelQuery, selection: choice.selection)
            }
        }
    }

    private var content: some View {
        Form {
            Group {
                if let chat, problem != nil {
                    Section {
                        Button {
                            chat.open(.lead)
                            dismiss()
                        } label: {
                            Label("All projects", systemImage: Vocabulary.Symbols.chat)
                        }
                    }
                }
                if let problem {
                    Section {
                        Text(problem)
                        Button("Reload") { Task { await load() } }
                        if project != "all" && chat == nil {
                            Button("All projects") { project = "all" }
                        }
                    }
                } else if let settings, loadedPairing == appState.chatScope, settings.project == project, focus == "check" {
                    inventory(settings)
                } else if let settings, loadedPairing == appState.chatScope, settings.project == project {
                    scopePicker(settings).id("scope")
                    if chat?.thread.taskId == nil { roleRows(settings) }
                    if chat == nil && !leadOnly { ToolDiagnosticsSection(settings.toolDiagnostics) }
                    if leadOnly {
                        Section {
                            if appState.offersTaskWorkflows {
                                let scope = appState.chatScope
                                PhoneTaskSettings(lead: true, app: appState) {
                                    try await appState.chatFetch(scope: scope) { try await $0.workProjects() }.projects
                                }.id(scope).id("leadSetup")
                            }
                            if chat != nil {
                                NavigationLink("Agents & Models…") {
                                    AgentsModelsView(appState: appState, project: project).id(appState.chatScope)
                                }
                            }
                        }
                    } else if settings.canChange {
                        inventory(settings)
                    }
                } else {
                    ProgressView("Loading settings…")
                }
                if let chat, !chat.recents.isEmpty {
                    let lists = appState.lists
                    let recentTasks = chat.recents.filter { !lists["chat:" + $0.thread.key].hidden }
                    Section("Tasks") {
                        ForEach(lists.ordered(recentTasks) { "chat:" + $0.thread.key }) { recent in
                            let key = "chat:" + recent.thread.key
                            let open = {
                                chat.open(recent.thread, title: recent.title)
                                dismiss()
                            }
                            Button(action: open) {
                                HStack {
                                    Label(recent.title, systemImage: Vocabulary.Symbols.thread)
                                    Spacer()
                                    RowPin(lists[key] == .pinned)
                                    if recent.thread == chat.thread { Image(systemName: Vocabulary.Symbols.selected) }
                                }
                                .frame(minHeight: 44)
                            }
                            .foregroundStyle(.primary)
                            .accessibilityAddTraits(recent.thread == chat.thread ? .isSelected : [])
                            .modifier(ListActions(app: appState, id: key, title: recent.title,
                                                  link: CompanionHandoff.chatURL(consoleUrl: appState.consoleUrl, thread: recent.thread),
                                                  canFile: appState.supportsLists,
                                                  deleteDetail: "Removes this conversation from your list. Messages and drafts stay available in Archived.") {
                                Button("Open", systemImage: "arrow.up.right.square", action: open)
                            } preview: { EmptyView() })
                        }
                    }
                }
            }
            .themedRowSurface()
        }
        .themedGroupedSurface()
    }

    private func scopePicker(_ data: AgentSettings) -> some View {
        Section {
            Picker("Project", selection: Binding(get: { chat?.thread.taskId == nil ? project : "task" }, set: { id in
                guard id != "task" else { return }
                project = id
                onPick?(id == "all" ? .lead : .project(id))
                if id == "all" { chat?.open(.lead) }
                else if let item = data.projects.first(where: { $0.id == id }) {
                    chat?.open(.project(id), title: item.name)
                }
            })) {
                if let chat, chat.thread.taskId != nil { Text(chat.threadTitle).tag("task") }
                Text("All projects").tag("all")
                ForEach(data.projects) { item in Text(item.name).tag(item.id) }
            }
            .disabled(checking || resettingLead)
            .accessibilityIdentifier("models.scope")
        }
    }

    private func roleRows(_ data: AgentSettings) -> some View {
        let tasks = data.roles.filter { $0.role != "lead" }
        return Group {
            Section {
                ForEach(data.roles.filter { $0.role == "lead" }) { choice in
                    if chat == nil, data.offersLeadEffort, data.canChange || appState.isDemoMode {
                        leadPicker(choice, data: data)
                    } else {
                        modelRow(choice, data: data)
                    }
                }
            } footer: {
                if let notice = data.notice { Text(notice) }
                else if !data.canChange { Text("Only a workspace operator can change these settings.") }
            }
            if !leadOnly && !tasks.isEmpty {
                Section("Task defaults") {
                    ForEach(tasks) { choice in modelRow(choice, data: data) }
                }
            }
        }
    }

    @ViewBuilder
    private func leadPicker(_ choice: AgentSettings.Choice, data: AgentSettings) -> some View {
        LabeledContent("Lead") {
            PhoneLeadModel(app: appState, project: data.project, pairing: loadedPairing,
                           working: appState.leadChat.isWorking)
                .id(appState.leadScope(data.project))
                .disabled(checking || resettingLead)
        }
        .id(choice.role)
        if choice.overridden {
            Button("Reset to defaults") {
                guard !resettingLead, loadedPairing == appState.chatScope, data.project == project else { return }
                resettingLead = true
                Task { await resetLead(data, pairing: loadedPairing) }
            }
            .disabled(checking || resettingLead || !appState.canRunActions)
        } else if data.project != "all" {
            Text("Using defaults").font(.footnote).foregroundStyle(.secondary)
        }
    }

    private func resetLead(_ data: AgentSettings, pairing: String?) async {
        defer { resettingLead = false }
        let change = ModelChange(settings: data, role: "lead", provider: nil, model: nil)
        do {
            if appState.isDemoMode, data.digest == "demo" {
                _ = try await appState.saveSampleLead(change)
            } else {
                let (reviewed, challenge) = try await appState.prepareModel(change, pairing: pairing)
                guard project == data.project, pairing == appState.chatScope else { return }
                _ = try await appState.setModel(reviewed, challenge: challenge, pairing: pairing)
            }
        } catch is CancellationError {
            return
        } catch {
            guard project == data.project, pairing == appState.chatScope else { return }
            problem = (error as? CompanionRPCError)?.message ?? (error as? ApprovalLocalRefusal)?.message
                ?? "Couldn’t confirm the reset. Reload to check the saved model."
        }
    }

    private func modelRow(_ choice: AgentSettings.Choice, data: AgentSettings) -> some View {
        let editable = data.canChange || (appState.isDemoMode && choice.role == "lead")
        return Button { editing = choice } label: {
            HStack(spacing: 12) {
                let group = data.catalog.first { $0.provider == choice.provider }
                AgentMark(id: group?.logo ?? choice.provider)
                VStack(alignment: .leading, spacing: 3) {
                    Text(choice.title)
                    Text(choice.summary(group)).foregroundStyle(.secondary)
                    if choice.effortUnavailable == true { Text(LeadModel.unavailable).font(.footnote) }
                    if project != "all" && !choice.overridden {
                        Text("Using defaults").font(.footnote).foregroundStyle(.secondary)
                    }
                }
                Spacer(minLength: 0)
                if editable { Image(systemName: Vocabulary.Symbols.next).font(.footnote).foregroundStyle(.secondary) }
            }
            .frame(minHeight: 44)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .disabled(!editable || checking)
        .accessibilityIdentifier("models.role.\(choice.role)")
        .id(choice.role)
    }

    private func inventory(_ data: AgentSettings) -> some View {
        let installed = data.agents.filter { $0.state != "not-installed" && $0.id != "gemini" }
        return Section("Agents on \(appState.workspaceLabel)") {
            if installed.isEmpty {
                Text(data.checkedAt == nil ? "Agents haven’t been checked yet." : "No installed agents found.")
                    .foregroundStyle(.secondary)
            }
            ForEach(installed) { agent in
                HStack(spacing: 12) {
                    AgentMark(id: agent.logo)
                    VStack(alignment: .leading, spacing: 3) {
                        Text(agent.id == "antigravity" ? "Antigravity (Gemini)" : agent.name)
                        if agent.state == "signed-in" && agent.signIn == nil {
                            HStack(spacing: 6) {
                                Circle()
                                    .fill(DesignTokens.statusDone)
                                    .frame(width: 6, height: 6)
                                    .accessibilityHidden(true)
                                Text("Signed in")
                                    .font(.subheadline).foregroundStyle(.secondary)
                            }
                        } else {
                            Text(agent.state == "signed-in" ? "Sign-in stopped working"
                                 : agent.state == "signed-out" ? "Signed out" : "Sign-in unknown")
                                .font(.subheadline).foregroundStyle(.secondary)
                        }
                    }
                    if agent.signIn == "code" || agent.signIn == "link" {
                        Spacer(minLength: 0)
                        Button("Sign in") { signingIn = agent }
                            .buttonStyle(.borderless)
                            .disabled(checking)
                            .accessibilityLabel("Sign in to \(agent.name)")
                            .accessibilityIdentifier("agent.signin.\(agent.id)")
                    }
                }
                .frame(minHeight: 44)
                .id(agent.id)
            }
            if data.canChange {
                Button { Task { await load(check: true) } } label: {
                    if checking { ProgressView("Checking…") }
                    else { Label(focus == "check" ? "Check again" : "Check", systemImage: Vocabulary.Symbols.refresh) }
                }
                .disabled(checking)
                .id("check")
                if focus != "check" {
                    NavigationLink { setup(data) } label: {
                        Label("Add an agent", systemImage: Vocabulary.Symbols.add)
                    }.id("add")
                }
            } else {
                Text("Only a workspace operator can check agent status.")
            }
        }
    }

    private func setup(_ data: AgentSettings) -> some View {
        ScrollViewReader { scroll in
            List {
                Group {
                    Section {
                        Text("Open Toolroll on your Mac and choose Settings → Agents to install or sign in. Then tap Check here.")
                    }
                    ForEach(data.agents.filter { $0.state == "not-installed" }) { agent in
                        HStack {
                            AgentMark(id: agent.logo)
                            VStack(alignment: .leading, spacing: 3) {
                                Text(agent.name)
                                Label(Vocabulary.Status.notInstalled.word, systemImage: Vocabulary.Status.notInstalled.sf)
                                    .font(.subheadline).foregroundStyle(.secondary)
                            }
                        }.id("install-" + agent.id)
                    }
                }
                .themedRowSurface()
            }
            .themedGroupedSurface()
            .onAppear { if let focus { scroll.scrollTo(focus, anchor: .center) } }
        }
        .phoneTitle("Agent setup")
    }

    private func load(check: Bool = false) async {
        let pairing = appState.chatScope
        let requested = project
        problem = nil
        checking = check
        defer { if pairing == appState.chatScope, project == requested { checking = false } }
        do {
            let read = try await appState.agentSettings(project: requested, check: check)
            guard pairing == appState.chatScope, project == requested, !Task.isCancelled else { return }
            appState.leadSettings.remember(read, scope: appState.leadScope(requested))
            loadedPairing = pairing
            settings = read
        } catch {
            guard pairing == appState.chatScope, project == requested, !Task.isCancelled else { return }
            settings = nil
            problem = focus == "check" ? "Couldn’t check agent status." : modelLoadProblem(error)
        }
    }
}

func modelLoadProblem(_ error: Error) -> String {
    guard let rpc = error as? CompanionRPCError else { return "Couldn’t reach your Mac." }
    return rpc.code == "route_not_allowed" ? "Update Toolroll on your Mac to manage agents." : rpc.message
}

extension AgentSettings {
    func shortName(_ role: String) -> String? {
        guard let choice = roles.first(where: { $0.role == role }), let provider = choice.provider else { return nil }
        let group = catalog.first { $0.provider == provider }
        guard let model = choice.model, model != "default" else { return group?.label ?? choice.agentName }
        let name = group?.options.first { $0.value == model }?.title ?? model
        return name.hasPrefix("Claude ") ? String(name.dropFirst(7)) : name
    }
}

private extension AgentSettings.Choice {
    var title: String {
        switch role {
        case "plan": "Planning"
        case "build": "Building"
        case "review": "Review"
        case "lead": "Lead"
        default: role
        }
    }

    var agentName: String {
        let name = LeadModel.logo(for: provider ?? "")
        return name.prefix(1).uppercased() + name.dropFirst()
    }

    func summary(_ group: AgentSettings.Group?) -> String {
        guard let provider else { return "Not set" }
        let name = group?.label ?? agentName
        if provider.hasSuffix("-api") { return "\(name) · \(model ?? "Default") · Mac only" }
        guard let model, model != "default" else { return name }
        let label = group?.options.first { $0.value == model }?.title
        let title = label ?? model
        let prefix = title.lowercased().hasPrefix(name.lowercased() + " ") ? nil : name
        return [prefix, title, effort.map(LeadModel.label(for:))].compactMap { $0 }.joined(separator: " · ")
    }
}

private struct ModelList: View {
    let appState: CompanionAppState
    let settings: AgentSettings
    let choice: AgentSettings.Choice
    let pairing: String?
    let saved: (AgentSettings) -> Void
    let addProvider: () -> Void
    @Environment(\.dismiss) private var dismiss
    @State var search = ""
    @State var selection: LeadSelection
    private var editingLead: Bool { choice.role == "lead" && settings.offersLeadEffort }
    private struct Review {
        let choice: ModelChange
        let challenge: ApprovalChallengeResponse
        let pairing: String?
    }
    @State private var review: Review?
    @State private var saving = false
    @State private var problem: String?

    var body: some View {
        ScrollViewReader { proxy in models(proxy) }
    }

    private var selectionSection: some View {
        Section {
            if appState.hasSeveralMacs { LabeledContent("Mac", value: appState.workspaceLabel) }
            LabeledContent("Project", value: settings.scopeLabel ?? "Unavailable")
            if editingLead {
                let model = settings.leadModel(selection)
                let agent = settings.catalog.first { $0.provider == selection.provider }?.label
                let label = model?.label ?? (selection.model.isEmpty ? "Choose below" : selection.model)
                LabeledContent("Model", value: [agent, label].compactMap { $0 }.joined(separator: " · "))
                    .id("lead.selection")
                LeadEffortPicker(model: model, effort: $selection.effort,
                                 unavailable: choice.effortUnavailable == true && selection == choice.selection)
            }
            if choice.overridden && search.isEmpty {
                Button("Reset to defaults") { save(provider: nil, model: nil) }
            }
        }
    }

    @ViewBuilder private var reviewSuggestion: some View {
        if choice.role == "review", search.isEmpty, settings.canChange, let offer = settings.reviewSuggestion,
           !appState.lists["review-default"].hidden {
            VStack(alignment: .leading, spacing: 4) {
                Text(offer.words).foregroundStyle(.secondary)
                HStack(spacing: 20) {
                    Button(offer.action) { save(provider: offer.provider, model: offer.model) }
                        .frame(minHeight: 44)
                    Button("Dismiss") {
                        saving = true
                        Task {
                            defer { saving = false }
                            do { try await appState.setListItem("review-default", to: .deleted) }
                            catch { problem = "Couldn’t dismiss the suggestion. Try again." }
                        }
                    }
                    .frame(minHeight: 44)
                }
                .buttonStyle(.borderless)
            }
        }
    }

    private func providerSection(_ group: AgentSettings.Group, proxy: ScrollViewProxy) -> some View {
        let titles = LeadModel.titles(group.options, showPrices: true)
        return Section {
            ForEach(Array(group.options.enumerated()), id: \.element.value) { index, option in
                modelRow(option, title: titles[index], provider: group.provider, proxy: proxy)
            }
        } header: {
            providerHeader(group)
        }
    }

    private func providerHeader(_ group: AgentSettings.Group) -> some View {
        HStack {
            AgentMark(id: group.logo)
            Text(group.provider == "antigravity" ? "Gemini (Antigravity)" : group.label)
            let providers = settings.agents.filter {
                $0.id == group.logo || (group.provider == "gemini-subscription" && $0.id == "antigravity")
            }
            let installed = providers.filter { $0.state != "not-installed" }
            if !providers.isEmpty {
                if !installed.isEmpty && installed.allSatisfy({ $0.state == "signed-out" }) { Text("Signed out") }
                if choice.role == "lead" && installed.isEmpty {
                    Label(Vocabulary.Status.notInstalled.word, systemImage: Vocabulary.Status.notInstalled.sf)
                }
            }
        }
        .textCase(nil)
    }

    private func modelRow(_ option: LeadModel, title: String, provider: String, proxy: ScrollViewProxy) -> some View {
        let selected = provider == selection.provider && option.value == selection.model
        return Button {
            if editingLead {
                selection.select(provider, option)
                proxy.scrollTo("lead.selection", anchor: .top)
            } else { save(provider: provider, model: option.value) }
        } label: {
            HStack {
                Text(title).multilineTextAlignment(.leading)
                Spacer()
                if selected { Image(systemName: Vocabulary.Symbols.selected).accessibilityHidden(true) }
            }
            .frame(minHeight: 44)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityAddTraits(selected ? .isSelected : [])
        .accessibilityIdentifier("model.\(provider).\(option.value)")
    }

    private func models(_ proxy: ScrollViewProxy) -> some View {
        NavigationStack {
            let groups = settings.groups(for: choice.role, search: search)
            List {
                Group {
                    selectionSection
                    if !appState.isDemoMode { Button("Add a provider…", action: addProvider).disabled(saving) }
                    reviewSuggestion
                    if groups.isEmpty && !search.isEmpty {
                        ContentUnavailableView.search(text: search)
                            .listRowBackground(Color.clear)
                    }
                    ForEach(groups) { group in
                        providerSection(group, proxy: proxy)
                    }
                }
                .themedRowSurface()
            }
            .themedGroupedSurface()
            .disabled(saving)
            .searchable(text: $search, prompt: "Agent or model")
            .phoneTitle(choice.title)
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("Cancel") { dismiss() }.disabled(saving) }
                ToolbarItem(placement: .confirmationAction) {
                    if saving { ProgressView("Saving…") }
                    else if editingLead {
                        Button("Save") {
                            let clear = choice.effort != nil || choice.effortUnavailable == true
                            let effort = selection.effort == "auto" && !clear ? nil : selection.effort
                            submit(ModelChange(settings: settings, role: "lead", provider: selection.provider,
                                               model: selection.model, effort: effort), pairing: pairing)
                        }
                        .disabled(settings.leadModel(selection) == nil)
                    }
                }
            }
            .alert("Change these models?", isPresented: Binding(get: { review != nil }, set: { if !$0 { review = nil } }), presenting: review) { pending in
                Button("Continue") { submit(pending.choice, pairing: pending.pairing, confirmed: pending.challenge) }
                Button("Cancel", role: .cancel) {}
            } message: { pending in
                let change = pending.choice
                let selection = change.provider.map { "\($0) · \(change.model ?? "default")" } ?? "defaults"
                Text((["\(settings.scopeLabel ?? "") · \(choice.title) \(selection)"] + change.repairFollowed.map(\.summary)).joined(separator: "\n"))
            }
            .alert("Couldn’t confirm the change", isPresented: Binding(get: { problem != nil }, set: { if !$0 { problem = nil } })) {
                Button("OK") { dismiss() }
            } message: { Text(problem ?? "") }
        }
        .themedSheetBackground()
        .presentationDetents(editingLead ? [.large] : [.medium, .large])
        .presentationDragIndicator(.visible)
        .interactiveDismissDisabled(saving)
    }

    private func save(provider: String?, model: String?) {
        submit(ModelChange(settings: settings, role: choice.role, provider: provider, model: model), pairing: pairing)
    }

    private func submit(_ change: ModelChange, pairing: String?, confirmed: ApprovalChallengeResponse? = nil) {
        guard !saving, pairing == appState.chatScope else { return }
        saving = true
        Task {
            defer { saving = false }
            do {
                if appState.isDemoMode && settings.digest == "demo" {
                    saved(try await appState.saveSampleLead(change))
                    dismiss()
                    return
                }
                let challenge: ApprovalChallengeResponse
                if let confirmed {
                    challenge = confirmed
                } else {
                    let (reviewed, prepared) = try await appState.prepareModel(change, pairing: pairing)
                    if !reviewed.repairFollowed.isEmpty {
                        review = Review(choice: reviewed, challenge: prepared, pairing: pairing)
                        return
                    }
                    challenge = prepared
                }
                saved(try await appState.setModel(change, challenge: challenge, pairing: pairing))
                dismiss()
            } catch is CancellationError {
                return
            } catch {
                problem = (error as? CompanionRPCError)?.message ?? (error as? ApprovalLocalRefusal)?.message
                    ?? "Check the saved choice when your Mac reconnects."
                if appState.chatScope == pairing,
                   let latest = try? await appState.agentSettings(project: change.project, check: false) {
                    saved(latest)
                }
            }
        }
    }
}

struct PhoneLeadModel: View, Equatable {
    nonisolated static func == (lhs: Self, rhs: Self) -> Bool {
        lhs.app === rhs.app && lhs.project == rhs.project && lhs.pairing == rhs.pairing && lhs.working == rhs.working &&
            lhs.onDemand == rhs.onDemand && lhs.short == rhs.short && (lhs.told == nil) == (rhs.told == nil)
    }

    let app: CompanionAppState
    let project: String
    let pairing: String?
    let working: Bool
    /// Reads nothing until it's opened. Otherwise it reads once its first frame is up.
    var onDemand = false
    /// Given where only the agent's logo fits: what went wrong is then said by the caller.
    var told: ((String?) -> Void)?
    /// The logo shown before the settings are read again: the Mac it's from, and the agent.
    @AppStorage("home.lead.logo") private var lastLogo = ""
    /// Beside the live shelf: a logo and a short name, with any problem inside its menu.
    var short = false
    @State private var state = LeadPickerState<AgentSettings>()
    @State private var visible = false
    @State private var open = false
    @State private var reload = 0
    @State private var recovery: Recovery?
    @State private var save: Task<Void, Never>?

    private struct Recovery {
        let problem: String?
        let close: Bool
    }

    private var read: AgentSettings? { state.read }
    private var role: AgentSettings.Choice? { read?.roles.first { $0.role == "lead" } }
    private var ready: Bool {
        state.ready(app.leadSettingsRevision) && app.canRunActions && (app.isDemoMode || read?.canChange == true)
    }

    private var blocked: Bool {
        if !open && !app.canRunActions { return true }
        if !app.isDemoMode && read?.canChange == false { return true }
        return !onDemand && read == nil && state.problem == nil && !open
    }

    private var menu: LeadModelMenu {
        let choices = read?.groups(for: "lead", search: "") ?? []
        let groups = choices.map { LeadModelMenu.Subscription($0.provider, $0.label, $0.options) }
        var again: (@MainActor () -> Void)?
        if app.canRunActions { again = { refresh() } }
        return LeadModelMenu(groups, digest: read?.digest, current: role?.selection, unavailable: role?.effortUnavailable == true, working: working,
                             presented: $open, failure: state.problem, mark: short || told == nil ? nil : mark, short: short,
                             pending: state.pending, ready: ready, needsReload: state.needsReload, reload: again, pick: { pick($0) })
    }

    private var picker: some View {
        VStack(alignment: .leading, spacing: DesignTokens.spaceXs) {
            menu
                .equatable()
                .modifier(CrewMarks())
                .disabled(blocked)
            if !short, !open, let problem = state.problem, told == nil {
                Text(problem).font(DesignTokens.typeFootnote).foregroundStyle(.secondary)
            }
        }
    }

    var body: some View {
        picker
        .onChange(of: state.problem) { tellProblem() }
        .onChange(of: open) { tellProblem() }
        .onChange(of: app.canRunActions) { _, connected in
            if !connected { interruptSave() }
        }
        .onChange(of: logo) { if let logo { lastLogo = (pairing ?? "") + "\n" + logo } }
        .afterLeadFrame($visible)
        .task(id: [app.leadScope(project), String(wanted), String(app.leadSettingsRevision), String(app.canRunActions), String(reload)]) {
            guard wanted, app.canRunActions, pairing == app.chatScope else { return }
            if let recovery {
                await load(failure: recovery.problem)
                guard !Task.isCancelled, pairing == app.chatScope else { return }
                self.recovery = nil
                if state.problem != nil { open = true }
                else if recovery.close { open = false }
            } else if state.pending == nil { await load() }
        }
    }

    private func tellProblem() {
        told?(open || (short && app.canRunActions) ? nil : state.problem)
    }

    private func interruptSave() {
        guard pairing == app.chatScope, state.pending != nil else { return }
        save?.cancel()
        recovery = nil
        app.leadSettings.invalidate(app.leadScope(project))
        state.connectionLost()
    }

    private func pick(_ selection: LeadSelection) {
        guard let read, let role, ready, pairing == app.chatScope,
              state.beginSave(selection, revision: app.leadSettingsRevision) else { return }
        let auto = selection.effort == "auto" && role.effort == nil && role.effortUnavailable != true
        let change = ModelChange(settings: read, role: "lead", provider: selection.provider,
                                 model: selection.model, effort: auto ? nil : selection.effort)
        let closeAfterSave = short && selection.notice(previous: role.selection) == nil
        save = Task {
            do {
                let saved: AgentSettings
                if app.isDemoMode && read.digest == "demo" {
                    saved = try await app.saveSampleLead(change)
                } else {
                    let (reviewed, challenge) = try await app.prepareModel(change, pairing: pairing)
                    try Task.checkCancellation()
                    saved = try await app.setModel(reviewed, challenge: challenge, pairing: pairing)
                }
                guard !Task.isCancelled, pairing == app.chatScope, saved.project == project else { return }
                state.loaded(saved, revision: app.leadSettingsRevision)
                if closeAfterSave { open = false }
            } catch {
                guard !Task.isCancelled, pairing == app.chatScope else { return }
                guard app.canRunActions else { interruptSave(); return }
                let message = (error as? CompanionRPCError)?.message ?? (error as? ApprovalLocalRefusal)?.message
                    ?? "Couldn’t confirm the change. Check the saved model."
                app.leadSettings.invalidate(app.leadScope(project))
                let cancelled = error is CancellationError
                if !cancelled { state.failed(message) }
                recovery = Recovery(problem: cancelled ? nil : message, close: closeAfterSave)
                if short && cancelled { told?("Model change canceled.") }
                reload += 1
            }
        }
    }

    private var logo: String? {
        guard let provider = role?.provider else { return nil }
        return LeadModel.logo(for: provider)
    }

    private var mark: Image {
        let last = lastLogo.split(separator: "\n", omittingEmptySubsequences: false)
        let known = logo ?? (last.count == 2 && last[0] == pairing ?? "" ? String(last[1]) : nil)
        return known.flatMap { UIImage(named: "Agent-" + LeadModel.logo(for: $0)) }.map { Image(uiImage: $0) } ?? Image(systemName: Vocabulary.Symbols.agents)
    }

    private var wanted: Bool { onDemand ? open || read != nil || app.isDemoMode : visible }

    private func refresh() {
        guard app.canRunActions, state.pending == nil, !state.loading, pairing == app.chatScope else { return }
        state.refreshing()
        app.leadSettings.invalidate(app.leadScope(project))
        reload += 1
    }

    private func load(failure: String? = nil) async {
        guard pairing == app.chatScope else { return }
        let revision = app.leadSettingsRevision
        state.refreshing(failure: failure)
        do {
            let value = try await app.leadSettings.read(app.leadScope(project)) { [app, project] in
                try await app.agentSettings(project: project, check: false)
            }
            guard !Task.isCancelled, pairing == app.chatScope, value.project == project else { return }
            let saved = value.roles.first { $0.role == "lead" }?.model
            let empty = saved == nil && value.groups(for: "lead", search: "").isEmpty
            state.loaded(value, revision: revision, failure: failure ?? (empty ? "No Lead models available." : nil))
        } catch {
            if !Task.isCancelled && pairing == app.chatScope { state.failed(failure ?? modelLoadProblem(error)) }
        }
    }
}
