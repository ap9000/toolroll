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
                        editing = role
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
                    if chat == nil { ToolDiagnosticsSection(settings.toolDiagnostics) }
                    if chat?.thread.taskId == nil { roleRows(settings) }
                    if leadOnly {
                        Section {
                            if appState.offersTaskWorkflows {
                                let scope = appState.chatScope
                                PhoneTaskSettings(lead: true, app: appState) {
                                    try await appState.chatFetch(scope: scope) { try await $0.workProjects() }.projects
                                }.id(scope).id("leadSetup")
                            }
                            NavigationLink("Agents & Models…") {
                                AgentsModelsView(appState: appState, project: project).id(appState.chatScope)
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
            .disabled(checking)
            .accessibilityIdentifier("models.scope")
        }
    }

    private func roleRows(_ data: AgentSettings) -> some View {
        Section {
            ForEach(data.roles.filter { !leadOnly || $0.role == "lead" }) { choice in
                let editable = data.canChange || (appState.isDemoMode && choice.role == "lead")
                Button { editing = choice } label: {
                    HStack(spacing: 12) {
                        let group = data.catalog.first { $0.provider == choice.provider }
                        AgentMark(id: group?.logo ?? choice.provider?.replacingOccurrences(of: "-subscription", with: ""))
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
        } footer: {
            if let notice = data.notice { Text(notice) }
            else if !data.canChange { Text("Only a workspace operator can change these settings.") }
        }
    }

    private func inventory(_ data: AgentSettings) -> some View {
        let installed = data.agents.filter { $0.state != "not-installed" }
        return Section("Agents on \(appState.workspaceLabel)") {
            if installed.isEmpty {
                Text(data.checkedAt == nil ? "Agents haven’t been checked yet." : "No installed agents found.")
                    .foregroundStyle(.secondary)
            }
            ForEach(installed) { agent in
                HStack(spacing: 12) {
                    AgentMark(id: agent.logo)
                    VStack(alignment: .leading, spacing: 3) {
                        Text(agent.name)
                        Text(agent.state == "signed-in" ? (agent.signIn == nil ? "Signed in" : "Sign-in stopped working")
                             : agent.state == "signed-out" ? "Signed out" : "Sign-in unknown")
                            .font(.subheadline).foregroundStyle(.secondary)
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
        let name = group?.options.first { $0.value == model }?.label.components(separatedBy: " · ").first ?? model
        return name.hasPrefix("Claude ") ? String(name.dropFirst(7)) : name
    }
}

private extension AgentSettings.Choice {
    var title: String {
        switch role {
        case "plan": "Plans with"
        case "build": "Builds with"
        case "review": "Reviews with"
        case "lead": "Lead"
        default: role
        }
    }

    var agentName: String {
        let name = (provider ?? "").replacingOccurrences(of: "-subscription", with: "")
        return name.prefix(1).uppercased() + name.dropFirst()
    }

    func summary(_ group: AgentSettings.Group?) -> String {
        guard let provider else { return "Not set" }
        let name = group?.label ?? agentName
        if provider.hasSuffix("-api") { return "\(name) · \(model ?? "Default") · Mac only" }
        guard let model, model != "default" else { return name }
        let label = group?.options.first { $0.value == model }?.label.components(separatedBy: " · ").first
        return [name, label ?? model, effort.map(LeadModel.label(for:))].compactMap { $0 }.joined(separator: " · ")
    }
}

struct AgentMark: View {
    let id: String?
    var size: CGFloat = 24

    var body: some View {
        Group {
            if let id, let mark = UIImage(named: "Agent-" + id) {
                Image(uiImage: mark).resizable().scaledToFit()
            } else {
                Image(systemName: Vocabulary.Symbols.agents)
            }
        }
        .frame(width: size, height: size)
        .foregroundStyle(.primary)
        .accessibilityHidden(true)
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

    private func models(_ proxy: ScrollViewProxy) -> some View {
        NavigationStack {
            let groups = settings.groups(for: choice.role, search: search)
            List {
                Group {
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
                    if !appState.isDemoMode { Button("Add a provider…", action: addProvider).disabled(saving) }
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
                    if groups.isEmpty && !search.isEmpty {
                        ContentUnavailableView.search(text: search)
                            .listRowBackground(Color.clear)
                    }
                    ForEach(groups) { group in
                        Section {
                            ForEach(group.options) { option in
                                let selected = group.provider == selection.provider && option.value == selection.model
                                Button {
                                    if editingLead {
                                        selection.select(group.provider, option)
                                        proxy.scrollTo("lead.selection", anchor: .top)
                                    } else { save(provider: group.provider, model: option.value) }
                                } label: {
                                    HStack {
                                        Text(option.label).multilineTextAlignment(.leading)
                                        Spacer()
                                        if selected { Image(systemName: Vocabulary.Symbols.selected) }
                                    }
                                    .frame(minHeight: 44)
                                    .contentShape(Rectangle())
                                }
                                .buttonStyle(.plain)
                                .accessibilityAddTraits(selected ? .isSelected : [])
                                .accessibilityIdentifier("model.\(group.provider).\(option.value)")
                            }
                        } header: {
                            HStack {
                                AgentMark(id: group.logo)
                                Text(group.label)
                                if let agent = settings.agents.first(where: { $0.id == group.logo }) {
                                    if agent.state == "signed-out" { Text("Signed out") }
                                    if choice.role == "lead" && agent.state == "not-installed" {
                                        Label(Vocabulary.Status.notInstalled.word, systemImage: Vocabulary.Status.notInstalled.sf)
                                    }
                                }
                            }
                            .textCase(nil)
                        }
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
            lhs.onDemand == rhs.onDemand && (lhs.told == nil) == (rhs.told == nil)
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
    @State private var read: AgentSettings?
    @State private var saving = false
    @State private var problem: String?
    @State private var visible = false
    @State private var open = false

    var body: some View {
        let role = read?.roles.first { $0.role == "lead" }
        let groups = read?.groups(for: "lead", search: "") ?? []
        VStack(alignment: .leading, spacing: DesignTokens.spaceXs) {
            LeadModelMenu(groups.map { .init($0.provider, $0.label, $0.options) },
                          digest: read?.digest, current: role?.selection, unavailable: role?.effortUnavailable == true, working: working,
                          presented: onDemand ? $open : nil, failure: problem, mark: told == nil ? nil : mark) { selection in
                guard let read, let role, !saving, pairing == app.chatScope else { return }
                let auto = selection.effort == "auto" && role.effort == nil && role.effortUnavailable != true
                let change = ModelChange(settings: read, role: "lead", provider: selection.provider,
                                         model: selection.model, effort: auto ? nil : selection.effort)
                saving = true
                problem = nil
                Task {
                    defer { saving = false }
                    do {
                        if app.isDemoMode && read.digest == "demo" {
                            self.read = try await app.saveSampleLead(change)
                        } else {
                            let (reviewed, challenge) = try await app.prepareModel(change, pairing: pairing)
                            self.read = try await app.setModel(reviewed, challenge: challenge, pairing: pairing)
                        }
                    } catch is CancellationError {
                        return
                    } catch {
                        problem = (error as? CompanionRPCError)?.message ?? (error as? ApprovalLocalRefusal)?.message
                            ?? "Couldn’t confirm the change. Check the saved model."
                        await load()
                    }
                }
            }
            .equatable()
            .disabled(saving || !app.canRunActions || (!app.isDemoMode && (onDemand ? read?.canChange == false : read?.canChange != true)))
            if let problem, told == nil {
                Button { Task { await load() } } label: {
                    Label(problem + " Reload", systemImage: "arrow.clockwise")
                        .font(DesignTokens.typeFootnote).frame(minHeight: DesignTokens.targetTouch)
                }
            }
        }
        .onChange(of: problem) { told?(problem) }
        .onChange(of: open) { if open, told != nil, problem != nil { Task { await load() } } }
        .onChange(of: logo) { if let logo { lastLogo = (pairing ?? "") + "\n" + logo } }
        .afterLeadFrame($visible)
        .task(id: [String(wanted), String(app.leadSettingsRevision), String(app.canRunActions)]) {
            if wanted && app.canRunActions && !saving { await load(refresh: false) }
        }
    }

    private var logo: String? {
        guard let provider = read?.roles.first(where: { $0.role == "lead" })?.provider else { return nil }
        return read?.catalog.first { $0.provider == provider }?.logo ?? provider.replacingOccurrences(of: "-subscription", with: "")
    }

    private var mark: Image {
        let last = lastLogo.split(separator: "\n", omittingEmptySubsequences: false)
        let known = logo ?? (last.count == 2 && last[0] == pairing ?? "" ? String(last[1]) : nil)
        return known.flatMap { UIImage(named: "Agent-" + $0) }.map { Image(uiImage: $0) } ?? Image(systemName: Vocabulary.Symbols.agents)
    }

    private var wanted: Bool { onDemand ? open || read != nil || app.isDemoMode : visible }

    private func load(refresh: Bool = true) async {
        guard pairing == app.chatScope else { return }
        if refresh { app.leadSettings.clear() }
        do {
            let value = try await app.leadSettings.read(app.leadScope(project)) { [app, project] in
                try await app.agentSettings(project: project, check: false)
            }
            guard !Task.isCancelled, pairing == app.chatScope, value.project == project else { return }
            read = value
            if !saving { problem = value.canChange && value.groups(for: "lead", search: "").isEmpty ? "No Lead models available." : nil }
        } catch {
            if !Task.isCancelled && !saving { problem = modelLoadProblem(error) }
        }
    }
}
