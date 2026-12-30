import Observation
import SwiftUI
import ToolrollCompanionCore
import ToolrollShared
import ToolrollSharedUI

/// New task on the phone: the projects come from the Mac, the words are the person's (or a GitHub issue's or pull
/// request's, read by the Mac's own gh), and the filing waits for its plan's approval, as the console's New task does.
@MainActor
@Observable
final class NewTaskModel {
    enum Phase: Equatable {
        case loading
        case ready
        case updateRequired
        /// The Mac said why this account can't (a viewer, no projects), or read access failed.
        case unavailable(String)
    }

    private(set) var phase: Phase = .loading
    private(set) var projects: [WorkProject] = []
    var project: String?
    var title = ""
    var details = ""
    var planFirst = true
    var plainTask = false
    let workflows = TaskWorkflowSelection()
    var preset: WorkflowPresetSummary? { !plainTask && link == nil && workflows.ready(project) ? workflows.preset : nil }
    var linkText = ""
    private(set) var link: LinkPreview?
    private(set) var readingLink = false
    private(set) var linkProblem: String?
    private(set) var filing = false
    private(set) var problem: String?
    /// The last filing whose outcome isn't known: an unchanged retry reuses its key, so it can't file twice.
    @ObservationIgnored private var pending: TaskCreateRequest?

    var titleCount: Int { title.trimmingCharacters(in: .whitespacesAndNewlines).count }
    var canFile: Bool {
        guard verified, !filing, !readingLink, phase == .ready,
              let project, projects.contains(where: { $0.id == project }) else { return false }
        if link != nil { return true }
        return (plainTask || workflows.ready(project)) && titleCount > 0 && titleCount <= WorkLimits.titleChars && details.count <= WorkLimits.descriptionChars
    }

    /// The Mac (pairing) this form was opened for: its projects, link reads and the filing go there only.
    let scope: String?
    private(set) var verified = false
    private(set) var refreshFailure: String?

    init(scope: String?, cached: [WorkProject], selected: String?) {
        self.scope = scope
        projects = cached
        project = selected ?? cached.first?.id
        // A cached menu lets someone write immediately. Only a current task.projects response permits filing.
        if !cached.isEmpty { phase = .ready }
    }

    func apply(_ answer: WorkProjects) {
        let firstLoad = projects.isEmpty && project == nil && !verified
        projects = answer.projects
        guard answer.canCreate else {
            verified = false
            phase = .unavailable(answer.problem ?? "You can't start tasks here.")
            return
        }
        if !projects.contains(where: { $0.id == project }) {
            // Never redirect words entered for a removed project to the first remaining one.
            project = firstLoad ? projects.first?.id : nil
        }
        verified = true
        refreshFailure = nil
        phase = .ready
    }

    func load(app: CompanionAppState) async {
        guard !filing else { return }
        guard let scope, scope == app.chatScope else {
            phase = .unavailable(loadFailureMessage(CompanionMacRoutingError.notActive))
            return
        }
        verified = false
        refreshFailure = nil
        if let features = app.macFeatures, !app.isDemoMode, !features.contains(WorkFeature.flag) {
            if app.supportsUpdates {
                phase = .updateRequired
            } else {
                phase = .unavailable("Update Toolroll on your Mac to start tasks from your \(CompanionDeviceName.current).")
            }
            return
        }
        do {
            let answer = try await app.chatFetch(scope: scope) { try await $0.workProjects() }
            guard !Task.isCancelled, scope == app.chatScope else { return }
            apply(answer)
            #if DEBUG
            if app.isDemoMode, let screen = app.debugScreen,
               let index = ["skill:new-task", "skill:several", "skill:missing"].firstIndex(of: screen), projects.indices.contains(index) {
                project = projects[index].id
            }
            #endif
        } catch {
            guard !Task.isCancelled, scope == app.chatScope else { return }
            if phase == .ready {
                refreshFailure = loadFailureMessage(error)
            } else {
                phase = .unavailable(loadFailureMessage(error))
            }
        }
    }

    func loadPresets(app: CompanionAppState) async {
        guard verified, scope == app.chatScope, let project else { return }
        await workflows.load(app.taskSource(projects), project: project)
        guard !Task.isCancelled, project == self.project, scope == app.chatScope else { return }
        if pending == nil && workflows.ready(project) { problem = nil }
    }

    func readLink(app: CompanionAppState) async {
        let url = linkText.trimmingCharacters(in: .whitespacesAndNewlines)
        guard scope == app.chatScope, verified, phase == .ready, let project, !url.isEmpty, !readingLink, !filing else { return }
        readingLink = true
        linkProblem = nil
        defer { readingLink = false }
        do {
            let scope = scope
            let preview = try await app.chatFetch(scope: scope) { try await $0.readLink(project: project, url: url) }
            guard scope == app.chatScope, self.project == project else { return }
            link = preview
        } catch {
            guard !Task.isCancelled, scope == app.chatScope, self.project == project else { return }
            linkProblem = (error as? CompanionRPCError)?.message ?? loadFailureMessage(error)
        }
    }

    func clearLink() {
        link = nil
        linkProblem = nil
    }

    private(set) var lastSetup: SendSetup?

    /// Files it; the new task's id on success.
    func file(app: CompanionAppState, setup pick: SendSetup? = nil) async -> TaskCreateResult? {
        guard scope == app.chatScope, canFile, let project else { return nil }
        let words = title.trimmingCharacters(in: .whitespacesAndNewlines)
        let more = details.trimmingCharacters(in: .whitespacesAndNewlines)
        let choice = pick ?? (pending == nil ? nil : lastSetup)
        lastSetup = choice
        let explicit = choice?.setup
        var request = TaskCreateRequest(
            project: project,
            title: link == nil ? words : nil,
            description: link == nil && !more.isEmpty ? more : nil,
            // A link's text is the plan to approve (as the console's import), and a workflow has its own steps: no
            // code-reading choice for either.
            planFirst: link == nil && preset == nil && (choice == nil || choice == .automatic) && !workflows.requiresWorkflow ? planFirst : false,
            preset: preset?.id,
            link: link.map { TaskCreateRequest.Link(url: $0.url, head: $0.head) },
            idempotencyKey: UUID().uuidString.lowercased()
        )
        request.planning = explicit?.planning
        request.communication = explicit?.communication
        if let pending, pending.sameAsk(request) { request = pending }
        filing = true
        problem = nil
        defer { filing = false }
        do {
            let sent = request
            let scope = scope
            let made = try await app.chatFetch(scope: scope) { try await $0.createTask(sent) }
            guard scope == app.chatScope else { return nil }
            pending = nil
            return made
        } catch {
            switch WorkWriteVerdict.of(error) {
            case .ambiguous:
                pending = request
                problem = "Your Mac didn’t confirm the task. Retry with the same details to avoid a duplicate."
            case .refused(let reason):
                pending = nil
                problem = reason
            }
            return nil
        }
    }
}

struct NewTaskView: View {
    let appState: CompanionAppState
    let onFiled: (TaskCreateResult) -> Void
    let onPromptFiled: (() -> Void)?
    @State private var model: NewTaskModel
    @State private var showLink = false
    @State private var customizing: WorkflowPresetSummary?
    @State private var filedCount = 0
    @FocusState private var focus: Field?
    @Environment(\.dismiss) private var dismiss

    init(appState: CompanionAppState, prompt: String = "", onPromptFiled: (() -> Void)? = nil,
         onFiled: @escaping (TaskCreateResult) -> Void) {
        self.appState = appState
        self.onFiled = onFiled
        self.onPromptFiled = onPromptFiled
        let words = HomeTaskPrompt(prompt)
        let supported = appState.isDemoMode || appState.macFeatures?.contains(WorkFeature.flag) != false
        let model = NewTaskModel(scope: appState.chatScope,
                                 cached: supported ? appState.workProjectChoices : [],
                                 selected: appState.workProject?.id)
        model.title = words.title
        model.details = words.details
        _model = State(initialValue: model)
    }

    enum Field: Hashable { case title, details, link }

    var body: some View {
        NavigationStack {
            Group {
                switch model.phase {
                case .loading:
                    ProgressView().frame(maxWidth: .infinity, maxHeight: .infinity)
                case .updateRequired:
                    PhoneUpdateLink(appState: appState, feature: "Starting tasks") {
                        unavailable("Starting tasks needs a newer version of Toolroll.")
                    }
                case .unavailable(let why):
                    unavailable(why)
                case .ready:
                    form
                }
            }
            .background(ToolrollTheme.paper.ignoresSafeArea())
            .phoneTitle("New task")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Cancel") { dismiss() }.disabled(model.filing)
                }
                if case .ready = model.phase {
                    ToolbarItem(placement: .confirmationAction) {
                        if model.filing {
                            ProgressView()
                        } else {
                            SetupSendButton(model.problem != nil ? "Retry" : model.preset == nil ? "File task" : "Start workflow",
                                            current: model.lastSetup ?? .automatic, inBar: true, send: { file(nil) },
                                            choose: model.link == nil ? { file($0) } : nil) {
                                Text(model.problem != nil ? "Retry" : model.preset == nil ? "File" : "Start")
                            }
                            .fontWeight(.semibold)
                            .disabled(!model.canFile)
                        }
                    }
                }
            }
        }
        .themedSheetBackground()
        .presentationDetents([.large])
        .interactiveDismissDisabled(model.filing)
        .onChange(of: appState.chatScope) { _, scope in if model.scope != scope { dismiss() } }
        .tint(ToolrollTheme.ink)
        .task {
            await model.load(app: appState)
            #if DEBUG
            // `--new-task-file`: files the drafted words once loaded (the Simulator has no UI automation here).
            if ProcessInfo.processInfo.arguments.contains("--new-task-file") {
                await model.loadPresets(app: appState)
                if let made = await model.file(app: appState) { finish(made) }
            }
            #endif
        }
        .sensoryFeedback(.success, trigger: filedCount)
        .onAppear(perform: applyDebugFill)
        .sheet(item: $customizing, onDismiss: { Task { await model.loadPresets(app: appState) } }) { preset in
            PhoneWorkflowSheet(app: appState, project: model.project, workflowID: preset.workflow ?? preset.templateId)
        }
    }

    /// Opening the workflow needs the Mac, and the one it named for this project.
    private var canCustomize: Bool {
        appState.editsWorkflows && !appState.isOffline && model.workflows.ready(model.project)
    }

    private func file(_ setup: SendSetup?) {
        Task { if let made = await model.file(app: appState, setup: setup) { finish(made) } }
    }

    private func finish(_ made: TaskCreateResult) {
        filedCount += 1
        if model.link == nil { onPromptFiled?() }
        if made.queued == true, let project = made.project {
            let name = model.projects.first { $0.id == project }?.name
            appState.leadChat.open(.project(project), title: name)
        } else { onFiled(made) }
        dismiss()
    }

    private func unavailable(_ why: String) -> some View {
        VStack(spacing: 14) {
            Image(systemName: "square.and.pencil")
                .font(.system(size: 30))
                .foregroundStyle(ToolrollTheme.muted)
            Text(why)
                .font(.callout)
                .foregroundStyle(ToolrollTheme.body)
                .multilineTextAlignment(.center)
                .fixedSize(horizontal: false, vertical: true)
            Button("Try again") { Task { await model.load(app: appState) } }
                .buttonStyle(OutlineButtonStyle(compact: true))
                .frame(maxWidth: 200)
        }
        .padding(32)
        .frame(maxWidth: .infinity, maxHeight: .infinity)
    }

    private var form: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 18) {
                projectPicker
                if let failure = model.refreshFailure {
                    Text(failure).font(.footnote).foregroundStyle(ToolrollTheme.danger)
                    Button("Try again") { Task { await model.load(app: appState) } }
                }
                if let link = model.link {
                    linkCard(link)
                } else {
                    words
                }
                if model.link == nil {
                    if let project = model.project {
                        TaskWorkflowField(model.workflows, project: project, source: appState.taskSource(model.projects),
                                          customize: canCustomize ? { customizing = $0 } : nil)
                    }
                    TextField("Details (optional)", text: $model.details, axis: .vertical)
                        .lineLimit(1...10)
                        .font(DesignTokens.typeCallout)
                        .focused($focus, equals: .details)
                        .padding(DesignTokens.spaceMd)
                        .card()
                        .accessibilityLabel("Details, optional")
                    if model.preset == nil && !model.workflows.requiresWorkflow && model.workflows.ready(model.project) { planToggle }
                    linkEntry
                }
                VStack(alignment: .leading, spacing: 6) {
                    if let problem = model.problem {
                        if model.link == nil, problem.localizedCaseInsensitiveContains("workflow changed") {
                            Button("Reload workflows") { Task { await model.loadPresets(app: appState) } }
                        }
                        Text(problem)
                            .font(.footnote)
                            .foregroundStyle(ToolrollTheme.danger)
                            .fixedSize(horizontal: false, vertical: true)
                            .accessibilityAddTraits(.updatesFrequently)
                    }
                    if model.link != nil || model.preset == nil && model.workflows.ready(model.project) {
                        Text("Nothing is built until you approve its plan.")
                            .font(.footnote)
                            .foregroundStyle(ToolrollTheme.muted)
                    }
                }
                .padding(.horizontal, 4)
            }
            .padding(20)
            .disabled(model.filing || model.readingLink)
        }
        .scrollDismissesKeyboard(.interactively)
        .task(id: model.verified ? model.project : nil) { [verified = model.verified, project = model.project] in
            guard verified, project == model.project else { return }
            #if DEBUG
            if ProcessInfo.processInfo.arguments.contains("--new-task-file") { return }
            #endif
            await model.loadPresets(app: appState)
        }
        .task {
            if model.title.isEmpty, model.link == nil { focus = .title }
        }
    }

    private var projectPicker: some View {
        HStack {
            Text("Project")
                .font(.subheadline)
                .foregroundStyle(ToolrollTheme.muted)
            Spacer(minLength: 12)
            Menu {
                Picker("Project", selection: $model.project) {
                    ForEach(model.projects) { project in
                        Text(project.name).tag(Optional(project.id))
                    }
                }
            } label: {
                HStack(spacing: 6) {
                    Text(model.projects.first { $0.id == model.project }?.name ?? "Choose")
                        .font(.subheadline.weight(.semibold))
                        .lineLimit(1)
                    Image(systemName: "chevron.up.chevron.down").font(.caption.weight(.semibold))
                }
                .foregroundStyle(ToolrollTheme.ink)
                .frame(minHeight: 44)
            }
            .accessibilityLabel("Project, \(model.projects.first { $0.id == model.project }?.name ?? "none")")
            .onChange(of: model.project) { model.clearLink() }
        }
        .padding(.horizontal, 16)
        .card()
    }

    private var words: some View {
        VStack(alignment: .leading, spacing: 6) {
            VStack(alignment: .leading, spacing: 0) {
                TextField("What should change?", text: $model.title, axis: .vertical)
                    .lineLimit(1...4)
                    .font(.body)
                    .focused($focus, equals: .title)
                    .padding(.horizontal, 16)
                    .padding(.vertical, 13)
                    .accessibilityLabel("What should change")
            }
            .card()
            if model.titleCount > WorkLimits.titleChars - 40 {
                Text("\(model.titleCount) / \(WorkLimits.titleChars)")
                    .font(.footnote.monospacedDigit())
                    .foregroundStyle(model.titleCount > WorkLimits.titleChars ? ToolrollTheme.danger : ToolrollTheme.muted)
                    .frame(maxWidth: .infinity, alignment: .trailing)
            }
        }
    }

    private var planToggle: some View {
        VStack(alignment: .leading, spacing: 6) {
            Toggle(isOn: $model.planFirst) {
                Text("Read code before planning").font(.subheadline.weight(.medium)).foregroundStyle(ToolrollTheme.ink)
            }
            .tint(ToolrollTheme.toggleOn)
            Text(model.planFirst
                 ? "The agent reads the code and asks you anything unclear, then writes the plan."
                 : "The agent writes the plan straight from your words. Faster for small, obvious changes.")
                .font(.footnote)
                .foregroundStyle(ToolrollTheme.muted)
                .fixedSize(horizontal: false, vertical: true)
        }
        .padding(16)
        .card()
    }

    @ViewBuilder
    private var linkEntry: some View {
        if showLink || !model.linkText.isEmpty {
            VStack(alignment: .leading, spacing: 8) {
                SectionLabel("From an issue or pull request")
                HStack(spacing: 8) {
                    TextField("https://github.com/…", text: $model.linkText)
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                        .keyboardType(.URL)
                        .focused($focus, equals: .link)
                        .submitLabel(.go)
                        .onSubmit { Task { await model.readLink(app: appState) } }
                        .padding(12)
                        .background(ToolrollTheme.raised, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
                    Button {
                        Task { await model.readLink(app: appState) }
                    } label: {
                        if model.readingLink { ProgressView() } else { Text("Read") }
                    }
                    .buttonStyle(PillButtonStyle())
                    .disabled(!model.verified || model.linkText.trimmingCharacters(in: .whitespaces).isEmpty || model.readingLink)
                }
                if let problem = model.linkProblem {
                    Text(problem).font(.footnote).foregroundStyle(ToolrollTheme.danger)
                } else {
                    Text("A github.com link in this project. Your Mac reads it, and its text becomes the task.")
                        .font(.footnote)
                        .foregroundStyle(ToolrollTheme.muted)
                }
            }
        } else {
            Button {
                showLink = true
                focus = .link
            } label: {
                Label("Start from an issue or pull request", systemImage: "link")
                    .font(.subheadline.weight(.medium))
                    .foregroundStyle(ToolrollTheme.ink)
                    .frame(minHeight: 44)
            }
        }
    }

    private func linkCard(_ link: LinkPreview) -> some View {
        VStack(alignment: .leading, spacing: 10) {
            HStack(alignment: .firstTextBaseline) {
                Text(link.label)
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(ToolrollTheme.muted)
                Spacer()
                Button("Remove") { model.clearLink() }
                    .font(.subheadline.weight(.medium))
                    .foregroundStyle(ToolrollTheme.ink)
                    .frame(minHeight: 44)
            }
            Text(link.title)
                .font(.headline)
                .foregroundStyle(ToolrollTheme.ink)
                .fixedSize(horizontal: false, vertical: true)
            if !link.body.isEmpty {
                Text(link.body)
                    .font(.footnote)
                    .foregroundStyle(ToolrollTheme.body)
                    .lineLimit(8)
                    .fixedSize(horizontal: false, vertical: true)
            }
            Text("Written outside Toolroll\(link.author.map { " by \($0)" } ?? ""). Its text becomes the plan, and you approve it.")
                .font(.footnote)
                .foregroundStyle(ToolrollTheme.muted)
                .fixedSize(horizontal: false, vertical: true)
        }
        .padding(16)
        .overlay(alignment: .leading) {
            Rectangle().fill(ToolrollTheme.controlLine).frame(width: 3).padding(.vertical, 14)
        }
        .card()
        .accessibilityElement(children: .contain)
    }

    /// DEBUG `--new-task-draft`: fills the composer with realistic words for screenshots.
    private func applyDebugFill() {
        #if DEBUG
        guard ProcessInfo.processInfo.arguments.contains("--new-task-draft"), model.title.isEmpty else { return }
        model.title = "Show tax on the checkout total"
        model.details = "Add a tax line under the subtotal on the checkout page, rounded to cents. Keep the total's current layout on phones."
        #endif
    }
}

extension CompanionAppState {
    var offersTaskWorkflows: Bool { usesDemoData || macFeatures?.contains(NewTaskOptions.feature) == true }

    func taskSource(_ projects: [WorkProject]) -> TaskWorkflowSource {
        let list = projects.map { ($0.id, $0.name) }
        if usesDemoData { return .demo(list) }
        let scope = chatScope
        return TaskWorkflowSource(projects: list, read: { project, before in
            if self.offersTaskWorkflows {
                let read = try await self.chatFetch(scope: scope) { try await $0.taskWorkflows(project: project, before: before) }
                return WorkflowPresetsResponse(presets: [], newTask: read)
            }
            return try await self.workflowPresets(project: project, scope: scope)
        }, save: { change, _ in
            do { try await self.chatFetch(scope: scope) { try await $0.saveTaskWorkflows(change) } }
            catch let error as CompanionRPCError { throw WorkflowEditError(said: error.message) }
        })
    }
}

struct PhoneTaskSettings: View {
    var lead = false
    let app: CompanionAppState
    let load: () async throws -> [WorkProject]
    @State private var showing = false

    var body: some View {
        Button(lead ? "Default setup" : "New task") { showing = true }
            .sheet(isPresented: $showing) { PhoneTaskSettingsSheet(lead: lead, app: app, load: load) }
    }
}

private struct PhoneTaskSettingsSheet: View {
    let lead: Bool
    let app: CompanionAppState
    let load: () async throws -> [WorkProject]
    @State private var projects: [WorkProject]?
    @State private var failed = false

    var body: some View {
        if let projects {
            if lead { LeadSetupSettings(source: app.taskSource(projects)) }
            else { NewTaskSettings(source: app.taskSource(projects)) }
        } else if failed {
            Button("Retry loading projects") { failed = false }
        } else {
            ProgressView().task {
                do { projects = try await load() }
                catch { if !Task.isCancelled { failed = true } }
            }
        }
    }
}
