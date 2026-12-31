import SwiftUI
import ToolrollShared

public enum WorkflowProblem: Error {
    case mac, unavailable, hiddenText
}

public extension EnvironmentValues {
    @Entry var workflowEditorLabel = "Open full editor"
}

let restrictedStepsReason = "Steps are read-only because this phone can’t show all their settings."

public struct WorkflowSheet: View {
    @Environment(\.workflowEditorLabel) private var editorLabel
    public typealias Load = @MainActor (String?, Int) async throws -> WorkflowList
    public typealias Preview = @MainActor (WorkflowInput) async throws -> WorkflowReview
    public typealias Confirm = @MainActor (WorkflowInput, WorkflowReview) async throws -> WorkflowResult
    public typealias Open = @MainActor (String, String) async throws -> WorkflowEdit
    public typealias Save = @MainActor (WorkflowInput) async throws -> WorkflowResult
    /// Saves what a tap alone may change. Without it, a saved workflow opens in its steps.
    public typealias Tap = @MainActor (WorkflowTap, WorkflowEdit) async throws -> WorkflowTapped
    private let openEdit: Open?
    private let tap: Tap?
    /// The account and Mac this phone acts as: a review is signed only by the one that asked for it.
    private let session: @MainActor () -> String
    private let save: Save?
    private let workflowID: String?
    private let templatesOnly: Bool
    @State private var editor: WorkflowEdit?
    /// In place of the steps, for a saved workflow on an iPhone.
    @State private var quick: WorkflowIntentModel?
    @State private var editingRow: WorkflowList.Row?
    @State private var pendingEdit: String?
    private let load: Load
    private let preview: Preview
    private let confirm: Confirm
    private let proposal: Int?
    private let initialProject: String?
    private let offline: Bool
    public typealias SignIn = @MainActor (@escaping (Bool) -> Void) -> AnyView
    private let signIn: SignIn?
    @State private var signingIn = false
    @State private var signedInHere = false
    private var canChoose: Bool { list?.canAct != false || signIn != nil || signedInHere }
    private let say: WorkflowSay?
    private let adjust: WorkflowAdjusting?
    private let fullEditor: ((String?, String?) -> Void)?
    private let onOpenRun: ((String) -> Void)?
    private let close: (() -> Void)?
    private let dismissDraft: (() -> Void)?
    @Environment(\.dismiss) private var dismiss
    @State private var list: WorkflowList?
    @State private var row: WorkflowList.Row?
    @State private var choiceRow: WorkflowList.Row?
    @State private var browsingTemplates = false
    @State private var issue: WorkflowFieldError?
    @FocusState private var focused: Int?
    @AccessibilityFocusState private var spoken: Int?
    @Environment(\.toolrollThemeColors) private var colors
    @State private var answers: [String] = []
    @State private var review: WorkflowReview?
    @State private var target: WorkflowInput?
    @State private var result: WorkflowResult?
    @State private var search = ""
    @State private var busy = false
    @State private var retrying = false
    @State private var problem: String?
    @State private var needsMac = false

    public init(project: String? = nil, proposal: Int? = nil, offline: Bool = false, load: @escaping Load,
                preview: @escaping Preview, confirm: @escaping Confirm, fullEditor: ((String?, String?) -> Void)? = nil,
                openEdit: Open? = nil, tap: Tap? = nil, session: @escaping @MainActor () -> String = { "" }, save: Save? = nil, say: WorkflowSay? = nil, adjust: WorkflowAdjusting? = nil, workflowID: String? = nil, templatesOnly: Bool = false,
                signIn: SignIn? = nil, dismissDraft: (() -> Void)? = nil, onOpenRun: ((String) -> Void)? = nil,
                initialResult: WorkflowResult? = nil, initialChoiceRow: WorkflowList.Row? = nil, close: (() -> Void)? = nil) {
        self.openEdit = openEdit
        self.tap = tap
        self.session = session
        self.save = save
        self.say = say
        self.adjust = adjust
        self.workflowID = workflowID
        self.templatesOnly = templatesOnly
        self.signIn = signIn
        self.close = close
        self.onOpenRun = onOpenRun
        initialProject = project
        self.proposal = proposal
        self.offline = offline
        self.load = load
        self.preview = preview
        self.confirm = confirm
        self.fullEditor = fullEditor
        self.dismissDraft = dismissDraft
        _result = State(initialValue: initialResult)
        _choiceRow = State(initialValue: initialChoiceRow)
    }

    private func finish() {
        if let close { close() } else { dismiss() }
    }

    public var body: some View {
        Group {
            #if os(iOS)
            if let quick {
                WorkflowIntentPage(model: quick, ask: adjust, offline: offline, openEditor: openEditor, start: startAction, close: leaveEditor) { source, step, done in
                    WorkflowEditor(source: source, offline: offline, reload: openEdit, preview: preview, confirm: confirm, save: save,
                                   say: say, openEditor: openEditor, start: nil, initialSelected: step, close: done) { _ in
                        done()
                        quick.refreshed()
                    }
                }
            } else {
                steps
            }
            #else
            steps
            #endif
        }
        .sheet(isPresented: $signingIn) {
            if let signIn {
                signIn { success in
                    guard signingIn else { return }
                    signingIn = false
                    if success {
                        signedInHere = true
                        if let id = pendingEdit {
                            pendingEdit = nil
                            Task { await edit(id) }
                        } else if let target { Task { await fetchReview(target) } }
                    } else {
                        pendingEdit = nil
                        if proposal != nil || workflowID != nil { finish() }
                    }
                }
            }
        }
    }

    private var steps: some View {
        Group {
            if let editor {
                WorkflowEditor(source: editor, offline: offline, reload: openEdit, preview: preview, confirm: confirm,
                               save: save, say: say, openEditor: openEditor, start: startAction, close: leaveEditor) { saved in
                    self.editor = nil
                    result = saved
                }
            } else {
                picker
            }
        }
    }

    private var openEditor: (() -> Void)? {
        guard let fullEditor else { return nil }
        let source = quick?.source ?? editor
        let id = source?.id ?? row?.workflowID ?? workflowID
        let project = source?.project ?? list?.project ?? initialProject
        return { fullEditor(id, project) }
    }

    private var startAction: (() -> Void)? {
        guard let editingRow, !editingRow.template, canChoose else { return nil }
        return {
            editor = nil
            quick = nil
            choose(editingRow)
        }
    }

    private func leaveEditor() {
        quick = nil
        if workflowID != nil { finish() }
        else {
            editor = nil
            editingRow = nil
        }
    }

    private var picker: some View {
        NavigationStack {
            VStack(spacing: 0) {
                content
                #if os(macOS)
                if hasActions {
                    HStack(spacing: 8) {
                        Spacer()
                        secondary
                        primary.buttonStyle(ThemeButtonStyle(compact: false, expand: false, busy: busy))
                    }.padding(16)
                }
                #endif
            }
            .navigationTitle(navigationTitle)
            #if os(iOS)
            .navigationBarTitleDisplayMode(.inline)
            .toolbarBackground(Color(uiColor: .systemGroupedBackground), for: .navigationBar)
            .toolbarBackground(.visible, for: .navigationBar)
            .safeAreaInset(edge: .bottom, spacing: 0) {
                if hasActions {
                    HStack(spacing: 12) {
                        Spacer(minLength: 0)
                        secondary.buttonStyle(.bordered)
                        primary.buttonStyle(.borderedProminent)
                    }
                    .controlSize(.large)
                    .buttonBorderShape(.capsule)
                    .padding(.horizontal, 16).padding(.vertical, 8)
                    .background(Color(uiColor: .systemGroupedBackground))
                }
            }
            #endif
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    if browsingTemplates && !templatesOnly && row == nil && review == nil && choiceRow == nil && result == nil {
                        Button("Back") { browsingTemplates = false }.disabled(busy)
                    } else if choiceRow != nil && row == nil && review == nil && result == nil {
                        Button("Back") { choiceRow = nil }.disabled(busy)
                    } else {
                        Button(hasActions ? "Close" : "Done") { finish() }.disabled(busy)
                    }
                }
                if !templatesOnly && !browsingTemplates && row == nil && choiceRow == nil && review == nil && result == nil && workflowID == nil && openEdit != nil && list != nil {
                    ToolbarItem(placement: .primaryAction) {
                        Button {
                            browsingTemplates = true
                        } label: {
                            Label("New workflow", systemImage: "plus")
                        }
                        .disabled(offline || busy)
                        .accessibilityIdentifier("workflow.newToolbar")
                    }
                }
            }
        }
        .task(id: offline) {
            if !offline && review == nil && list == nil && result == nil && row == nil { await open() }
        }
        .interactiveDismissDisabled(busy || signingIn)
        #if os(macOS)
        .frame(maxWidth: 480)
        .frame(width: close == nil ? 460 : nil, height: close == nil ? 560 : nil)
        #else
        .presentationDetents([.large])
        .presentationDragIndicator(.visible)
        .presentationBackground(Color(uiColor: .systemGroupedBackground))
        #endif
    }

    private func grouped<Content: View>(@ViewBuilder _ content: () -> Content) -> some View {
        #if os(iOS)
        List { content() }.listStyle(.insetGrouped)
            .listSectionSpacing(20)
            .contentMargins(.top, 8, for: .scrollContent)
            .scrollContentBackground(.hidden)
            .background(Color(uiColor: .systemGroupedBackground))
            .scrollDismissesKeyboard(.interactively)
        #else
        Form { content() }.formStyle(.grouped)
        #endif
    }

    private var navigationTitle: String {
        if let result { return run(result) == nil ? Vocabulary.Verbs.workflow : "Started" }
        if let choiceRow { return choiceRow.name }
        if browsingTemplates || templatesOnly { return "New workflow" }
        return row == nil && proposal == nil ? "Workflows" : Vocabulary.Verbs.workflow
    }

    @ViewBuilder private var content: some View {
        if let result {
            resultView(result)
        } else if needsMac {
            VStack {
                Text(verbatim: problem ?? "This workflow needs a full review.")
                if let row, openEdit != nil, list != nil {
                    Button("View steps") { Task { await edit(row.workflowID) } }.frame(minHeight: DesignTokens.targetTouch)
                }
                if openEditor == nil { Text("The full editor isn’t available on this connection.") }
                else if row == nil, let openEditor { Button(editorLabel, action: openEditor).frame(minHeight: DesignTokens.targetTouch) }
            }
        } else if let review {
            grouped {
                Self.reviewContent(review)
                feedback
            }
        } else if let row {
            questions(row)
        } else if let choiceRow {
            savedChoice(choiceRow)
        } else if let list, workflowID == nil {
            catalog(list)
        } else {
            VStack {
                feedback
                if busy && !retrying { ProgressView().accessibilityLabel("Loading workflows") }
            }
        }
    }

    /// The request a start made. A saved workflow answers with its own page, and nothing is running there yet.
    private func run(_ result: WorkflowResult) -> String? {
        result.href.flatMap { $0.hasPrefix("/t/") || $0.contains("card=") ? $0 : nil }
    }

    private func resultView(_ result: WorkflowResult) -> some View {
        grouped {
            Section {
                VStack(alignment: .leading, spacing: 12) {
                    HStack(alignment: .top, spacing: 10) {
                        Image(systemName: "checkmark.circle.fill")
                            .font(.title3)
                            .foregroundStyle(DesignTokens.statusDone)
                            .accessibilityHidden(true)
                        VStack(alignment: .leading, spacing: 4) {
                            Text(verbatim: result.said)
                                .font(.headline)
                                .foregroundStyle(DesignTokens.textPrimary)
                                .fixedSize(horizontal: false, vertical: true)
                                .accessibilityIdentifier("workflow.success")
                            if run(result) != nil {
                                Text("Your run is live and ready to follow.")
                                    .font(.footnote)
                                    .foregroundStyle(.secondary)
                            }
                        }
                    }
                    if let href = run(result), let onOpenRun {
                        Button {
                            finish()
                            onOpenRun(href)
                        } label: {
                            HStack(spacing: 8) {
                                Image(systemName: "arrow.right.circle.fill")
                                Text("Open run")
                            }
                            .font(.body.weight(.semibold))
                            .frame(maxWidth: .infinity, minHeight: 44)
                        }
                        #if os(iOS)
                        .buttonStyle(.borderedProminent)
                        .buttonBorderShape(.capsule)
                        #else
                        .buttonStyle(ThemeButtonStyle(compact: false, expand: true, busy: false))
                        #endif
                        .accessibilityIdentifier("workflow.openRun")
                    }
                }
                .padding(.vertical, 6)
            }
        }
    }

    private func savedChoice(_ item: WorkflowList.Row) -> some View {
        let canEdit = openEdit != nil && !item.id.hasPrefix("w-")
        return grouped {
            Section {
                VStack(alignment: .leading, spacing: 8) {
                    Text(verbatim: item.name)
                        .font(.headline)
                        .foregroundStyle(DesignTokens.textPrimary)
                        .fixedSize(horizontal: false, vertical: true)
                    Text(verbatim: item.detail ?? item.summary)
                        .font(.subheadline)
                        .foregroundStyle(.secondary)
                        .fixedSize(horizontal: false, vertical: true)
                    if !item.state.isEmpty {
                        Text(verbatim: item.state)
                            .font(.caption.weight(.medium))
                            .foregroundStyle(.secondary)
                    }
                }
                .padding(.vertical, 4)
            }
            Section {
                Button {
                    choiceRow = nil
                    choose(item)
                } label: {
                    HStack(spacing: 8) {
                        Image(systemName: "play.fill")
                        Text("Run workflow")
                    }
                    .font(.body.weight(.semibold))
                    .frame(maxWidth: .infinity, minHeight: 44)
                }
                #if os(iOS)
                .buttonStyle(.borderedProminent)
                .buttonBorderShape(.capsule)
                .listRowInsets(EdgeInsets(top: 6, leading: 12, bottom: 6, trailing: 12))
                .listRowBackground(Color.clear)
                .listRowSeparator(.hidden)
                #else
                .buttonStyle(ThemeButtonStyle(compact: false, expand: true, busy: busy))
                #endif
                .disabled(offline || busy || !canChoose)
                .accessibilityIdentifier("workflow.runChoice")

                if canEdit {
                    Button {
                        let target = item
                        choiceRow = nil
                        editingRow = target
                        Task { await edit(target.workflowID) }
                    } label: {
                        HStack(spacing: 8) {
                            Image(systemName: "slider.horizontal.3")
                            Text("Edit steps")
                        }
                        .font(.body.weight(.medium))
                        .frame(maxWidth: .infinity, minHeight: 44)
                    }
                    #if os(iOS)
                    .buttonStyle(.bordered)
                    .buttonBorderShape(.capsule)
                    .listRowInsets(EdgeInsets(top: 4, leading: 12, bottom: 6, trailing: 12))
                    .listRowBackground(Color.clear)
                    .listRowSeparator(.hidden)
                    #endif
                    .disabled(offline || busy)
                    .accessibilityIdentifier("workflow.editChoice")
                }
            }
            feedback
        }
    }

    private var hasActions: Bool {
        result == nil && (row != nil || !needsMac && (review != nil || retrying || ((list == nil || workflowID != nil) && problem != nil)))
    }

    @ViewBuilder private var secondary: some View {
        if row != nil {
            Button("Back") {
                if review == nil || row?.questions.isEmpty == true {
                    row = nil
                    if let workflowID { Task { await edit(workflowID) } }
                }
                review = nil
                needsMac = false
                issue = nil
                problem = nil
            }.disabled(busy)
        } else if review != nil, let dismissDraft {
            Button("Dismiss draft") { finish(); dismissDraft() }.disabled(busy || offline)
        }
    }

    @ViewBuilder private var primary: some View {
        if !needsMac || fullEditor != nil { primaryButton }
    }

    private var primaryButton: some View {
        let label = needsMac ? editorLabel : review?.button ?? (row != nil ? "Review" : proposal == nil ? "Try again" : "Review again")
        return Button {
            if needsMac { openEditor?() }
            else if let review, let target {
                Task {
                    await perform {
                        do { result = try await confirm(target, review) }
                        catch { self.review = nil; throw error }
                    }
                }
            } else if let row { reviewRow(row) }
            else { Task { retrying = true; await open(); retrying = false } }
        } label: {
            Text(verbatim: label)
                #if os(iOS)
                .frame(minWidth: 56)
                .opacity(busy ? 0 : 1)
                .overlay { if busy { ProgressView().controlSize(.small) } }
                #endif
        }
        .accessibilityLabel(Text(verbatim: label))
        .accessibilityIdentifier(review == nil ? "workflow.review" : "workflow.confirm")
        .disabled(busy || offline || review?.nonce.isEmpty == true || (row != nil && !canChoose))
    }

    @ViewBuilder static func reviewContent(_ review: WorkflowReview) -> some View {
        Section {
            VStack(alignment: .leading, spacing: 4) {
                Text(verbatim: review.title).font(.headline).accessibilityAddTraits(.isHeader)
                Text(verbatim: review.project).font(.footnote).foregroundStyle(.secondary)
            }.fixedSize(horizontal: false, vertical: true)
        }
        if let rows = review.rows, !rows.isEmpty, rows.allSatisfy({
            ["fact", "note", "step", "change"].contains($0.kind) || ($0.kind == "branch" && $0.routes != nil && $0.after != nil)
        }) {
            let steps = rows.filter { $0.kind == "step" || $0.kind == "branch" }
            let facts = rows.filter { row in
                if row.kind == "fact", row.label == "First step", row.text == steps.first?.label { return false }
                return row.kind == "fact" || row.kind == "note" || row.kind == "change"
            }
            Section {
                ForEach(facts.indices, id: \.self) { i in
                    VStack(alignment: .leading, spacing: 4) {
                        if !facts[i].label.isEmpty { Text(verbatim: facts[i].label).font(.footnote).foregroundStyle(.secondary) }
                        Text(verbatim: facts[i].text).font(.body)
                    }.fixedSize(horizontal: false, vertical: true)
                }
            }
            if !steps.isEmpty {
                Section("Steps") {
                    VStack(alignment: .leading, spacing: 12) {
                        ForEach(steps.indices, id: \.self) { i in
                            HStack(alignment: .firstTextBaseline, spacing: 8) {
                                Text("\(i + 1).").monospacedDigit().foregroundStyle(.secondary)
                                VStack(alignment: .leading, spacing: 4) {
                                    Text(verbatim: steps[i].label).font(.body.weight(.medium))
                                    let next = i + 1 < steps.count ? "Then → \(steps[i + 1].label)." : "Then done"
                                    if steps[i].kind != "step" || steps[i].text != next || steps[i].routes != nil || steps[i].after != nil {
                                        Text(verbatim: steps[i].text).font(.footnote).foregroundStyle(.secondary)
                                    }
                                    if let routes = steps[i].routes {
                                        ForEach(routes.indices, id: \.self) { j in
                                            let route = routes[j]
                                            VStack(alignment: .leading, spacing: 2) {
                                                Text(verbatim: route.answer).fontWeight(.medium)
                                                if let meaning = route.meaning { Text(verbatim: meaning) }
                                                Text(verbatim: "→ " + route.destination)
                                            }.font(.footnote)
                                        }
                                    }
                                    if let after = steps[i].after, !after.isEmpty {
                                        Text(verbatim: after).font(.footnote).foregroundStyle(.secondary)
                                    }
                                }
                            }.fixedSize(horizontal: false, vertical: true)
                        }
                    }
                }
            }
        } else {
            ForEach(review.lines.indices, id: \.self) { i in
                Text(verbatim: review.lines[i]).fixedSize(horizontal: false, vertical: true)
            }
        }
    }

    private func questions(_ row: WorkflowList.Row) -> some View {
        ScrollViewReader { proxy in
            grouped {
                Section {
                    Text(verbatim: row.name).font(.headline).fixedSize(horizontal: false, vertical: true)
                    ForEach(row.questions.indices, id: \.self) { i in
                        VStack(alignment: .leading, spacing: 6) {
                            Text(verbatim: row.questions[i]).font(.footnote).foregroundStyle(.secondary)
                            TextField("Answer", text: $answers[i], axis: .vertical)
                                .textFieldStyle(.plain)
                                #if os(iOS)
                                .lineLimit(1...4)
                                #endif
                                .padding(8).frame(minHeight: 44)
                                .background(colors.surfaceField, in: RoundedRectangle(cornerRadius: 8))
                                .focused($focused, equals: i).accessibilityFocused($spoken, equals: i)
                                .accessibilityLabel(Text(verbatim: row.questions[i]))
                                .accessibilityHint(Text(verbatim: issue?.field == i ? issue?.said ?? "" : ""))
                                .accessibilityIdentifier("workflow.answer.\(i)")
                                .onChange(of: answers[i]) { if issue?.field == i { issue = nil } }
                            if let issue, issue.field == i {
                                Text(verbatim: issue.said).foregroundStyle(.red).font(.footnote)
                            }
                        }.id(i)
                    }
                    DisclosureGroup("About this workflow") {
                        Text(verbatim: row.detail ?? row.summary).fixedSize(horizontal: false, vertical: true)
                        if !row.template { Text(verbatim: row.state).foregroundStyle(.secondary) }
                    }
                }
                feedback
            }
            .disabled(busy || offline)
            #if os(iOS)
            .onChange(of: focused) { _, field in
                if let field { proxy.scrollTo(field, anchor: .center) }
            }
            #endif
            .onChange(of: issue?.field) { _, i in
                if let i { proxy.scrollTo(i, anchor: .center); focused = i; spoken = i }
            }
        }
    }

    @ViewBuilder private var feedback: some View {
        if offline { Text("Reconnect to continue.").foregroundStyle(.secondary) }
        else if let problem { Text(verbatim: problem).foregroundStyle(.red) }
    }

    private func catalog(_ list: WorkflowList) -> some View {
        let showTemplatesOnly = templatesOnly || browsingTemplates
        let candidates = showTemplatesOnly ? list.rows.filter { $0.template && $0.id.hasPrefix("t-") } : list.rows
        let rows = candidates.filter { search.isEmpty || ([$0.name, $0.summary] + $0.questions).joined(separator: " ").localizedCaseInsensitiveContains(search) }
        return grouped {
            if list.projects.count > 1 {
                Picker("Project", selection: Binding(get: { list.project }, set: { project in
                    Task { await perform { self.list = try await firstPage(project) } }
                })) {
                    ForEach(list.projects) { project in Text(verbatim: project.name).tag(project.id) }
                }
            }
            if !showTemplatesOnly && openEdit != nil {
                Section {
                    Button {
                        browsingTemplates = true
                    } label: {
                        HStack(spacing: 10) {
                            Image(systemName: "plus.circle.fill")
                                .font(.title3)
                                .foregroundStyle(DesignTokens.tintAction)
                                .accessibilityHidden(true)
                            VStack(alignment: .leading, spacing: 2) {
                                Text("New workflow")
                                    .font(.body.weight(.semibold))
                                    .foregroundStyle(DesignTokens.textPrimary)
                                Text("Start from a preset or template")
                                    .font(.footnote)
                                    .foregroundStyle(.secondary)
                                    .lineLimit(1)
                            }
                            Spacer()
                            Image(systemName: Vocabulary.Symbols.next).font(.footnote).foregroundStyle(.secondary).accessibilityHidden(true)
                        }
                        .frame(maxWidth: .infinity, minHeight: 48, alignment: .leading)
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .disabled(offline || busy)
                    .accessibilityIdentifier("workflow.new")
                }
            }
            if rows.isEmpty && (!showTemplatesOnly || !list.more) { Text(search.isEmpty ? "No workflows yet. Tap New workflow to start from a preset." : "No matching workflows.") }
            ForEach([false, true], id: \.self) { template in
                let group = rows.filter { $0.template == template }
                if !group.isEmpty {
                    Section {
                        ForEach(group) { item in
                            let edits = openEdit != nil && !item.id.hasPrefix("w-") && (!item.template || item.id.hasPrefix("t-"))
                            Button {
                                if !item.template && edits && canChoose && tap == nil {
                                    // Run-first choice on saved workflows: offer Run (primary) or Edit steps.
                                    choiceRow = item
                                } else if edits {
                                    editingRow = item
                                    Task { await edit(item.workflowID) }
                                } else {
                                    choose(item)
                                }
                            } label: {
                                HStack {
                                    VStack(alignment: .leading, spacing: 4) {
                                        Text(verbatim: item.name).font(.body.weight(.medium)).fixedSize(horizontal: false, vertical: true)
                                        Text(verbatim: item.summary).foregroundStyle(.secondary).font(.footnote).lineLimit(1)
                                    }
                                    Spacer()
                                    if !item.template && canChoose && tap == nil {
                                        Text("Run")
                                            .font(.caption.weight(.semibold))
                                            .foregroundStyle(DesignTokens.tintAction)
                                            .padding(.horizontal, 8)
                                            .padding(.vertical, 3)
                                            .background(colors.tint.opacity(0.12), in: Capsule())
                                    }
                                    Image(systemName: Vocabulary.Symbols.next).font(.footnote).foregroundStyle(.secondary).accessibilityHidden(true)
                                }.frame(maxWidth: .infinity, minHeight: 52, alignment: .leading).contentShape(Rectangle())
                            }.buttonStyle(.plain).disabled(offline || (!edits && !canChoose))
                                .accessibilityLabel(Text(verbatim: item.name + ", " + item.summary))
                        }
                    } header: {
                        if template { Text(showTemplatesOnly ? "Presets & Templates" : "Templates") }
                        else { Text("Saved workflows") }
                    }
                }
            }
            if list.more, let offset = list.offset {
                Button("More workflows") { Task { await perform { self.list = list.appending(try await load(list.project, offset)) } } }
            }
            feedback
        }
        #if os(iOS)
        .searchable(text: $search, placement: .navigationBarDrawer(displayMode: .always), prompt: "Search workflows")
        #else
        .searchable(text: $search, prompt: "Search workflows")
        #endif
        .disabled(busy)
    }

    private func edit(_ id: String) async {
        guard let openEdit, let list else { return }
        if signIn != nil && !signedInHere {
            pendingEdit = id
            signingIn = true
            return
        }
        await perform {
            let opened = try await openEdit(list.project, id)
            guard opened.project == list.project, opened.id == id else { throw WorkflowProblem.unavailable }
            if let tap, opened.intent != nil { quick = WorkflowIntentModel(source: opened, tap: tap, preview: preview, confirm: confirm, reload: openEdit, session: session); adjust?.reset() }
            else { editor = opened }
        }
    }

    private func choose(_ item: WorkflowList.Row) {
        answers = item.answers
        issue = nil
        problem = nil
        row = item
        if item.questions.isEmpty { reviewRow(item) }
    }

    private func reviewRow(_ item: WorkflowList.Row) {
        guard let list else { return }
        let input = WorkflowInput(project: list.project, row: item, answers: answers)
        Task { await requestReview(input) }
    }

    private func requestReview(_ input: WorkflowInput) async {
        target = input
        if signIn != nil && !signedInHere { signingIn = true }
        else { await fetchReview(input) }
    }

    private func fetchReview(_ input: WorkflowInput) async {
        await perform { review = try await preview(input) }
    }

    private func firstPage(_ project: String?) async throws -> WorkflowList {
        var page = try await load(project, 0)
        var previous = 0
        while templatesOnly && page.more, let offset = page.offset, offset > previous {
            try Task.checkCancellation()
            page = page.appending(try await load(page.project, offset))
            previous = offset
        }
        return page
    }

    private func open() async {
        if let proposal { await requestReview(WorkflowInput(proposal: proposal)) }
        else {
            await perform { list = try await firstPage(initialProject) }
            if let workflowID, let list {
                editingRow = list.rows.first { $0.workflowID == workflowID }
                await edit(workflowID)
            }
        }
    }

    private func perform(_ work: @MainActor () async throws -> Void) async {
        guard !busy, !offline else { return }
        busy = true
        issue = nil
        problem = nil
        defer { busy = false }
        do { try await work() }
        catch let error as WorkflowFieldError where answers.indices.contains(error.field) { issue = error }
        catch let error as WorkflowEditError { problem = error.said; needsMac = error.onMac }
        catch WorkflowProblem.mac { needsMac = true }
        catch WorkflowProblem.hiddenText { problem = "Remove hidden characters before reviewing this workflow." }
        catch { problem = proposal == nil ? "Couldn’t verify this workflow. Check your answers and connection." : "Couldn’t verify this draft." }
    }
}
