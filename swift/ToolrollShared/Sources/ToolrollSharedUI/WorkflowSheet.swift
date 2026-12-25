import SwiftUI
import ToolrollShared

public enum WorkflowProblem: Error {
    case mac, unavailable, hiddenText
}

public struct WorkflowSheet: View {
    public typealias Load = @MainActor (String?, Int) async throws -> WorkflowList
    public typealias Preview = @MainActor (WorkflowInput) async throws -> WorkflowReview
    public typealias Confirm = @MainActor (WorkflowInput, WorkflowReview) async throws -> WorkflowResult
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
    private let onMac: (() -> Void)?
    private let close: (() -> Void)?
    private let dismissDraft: (() -> Void)?
    @Environment(\.dismiss) private var dismiss
    @State private var list: WorkflowList?
    @State private var row: WorkflowList.Row?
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
                preview: @escaping Preview, confirm: @escaping Confirm, onMac: (() -> Void)? = nil,
                signIn: SignIn? = nil, dismissDraft: (() -> Void)? = nil, close: (() -> Void)? = nil) {
        self.signIn = signIn
        self.close = close
        initialProject = project
        self.proposal = proposal
        self.offline = offline
        self.load = load
        self.preview = preview
        self.confirm = confirm
        self.onMac = onMac
        self.dismissDraft = dismissDraft
    }

    private func finish() {
        if let close { close() } else { dismiss() }
    }

    public var body: some View {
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
            .navigationTitle(row == nil && proposal == nil ? "Workflows" : Vocabulary.Verbs.workflow)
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
                    Button(hasActions ? "Close" : "Done") { finish() }.disabled(busy)
                }
            }
        }
        .task(id: offline) {
            if !offline && review == nil && list == nil && result == nil { await open() }
        }
        .sheet(isPresented: $signingIn) {
            if let signIn {
                signIn { success in
                    guard signingIn else { return }
                    signingIn = false
                    if success, let target {
                        signedInHere = true
                        Task { await fetchReview(target) }
                    } else if proposal != nil { finish() }
                }
            }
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

    @ViewBuilder private var content: some View {
        if let result {
            Text(verbatim: result.said).font(.headline).padding().accessibilityIdentifier("workflow.success")
        } else if needsMac {
            VStack {
                Text("This workflow needs a full review.")
                if row == nil { Button("Open on your Mac") { finish(); onMac?() }.frame(minHeight: 44) }
            }
        } else if let review {
            grouped {
                reviewContent(review)
                feedback
            }
        } else if let row {
            questions(row)
        } else if let list {
            catalog(list)
        } else {
            VStack {
                feedback
                if busy && !retrying { ProgressView().accessibilityLabel("Loading workflows") }
            }
        }
    }

    private var hasActions: Bool {
        result == nil && (row != nil || !needsMac && (review != nil || retrying || (list == nil && problem != nil)))
    }

    @ViewBuilder private var secondary: some View {
        if row != nil {
            Button("Back") {
                if review == nil || row?.questions.isEmpty == true { row = nil }
                review = nil
                needsMac = false
                issue = nil
                problem = nil
            }.disabled(busy)
        } else if review != nil, let dismissDraft {
            Button("Dismiss draft") { finish(); dismissDraft() }.disabled(busy || offline)
        }
    }

    private var primary: some View {
        let label = needsMac ? "Open on your Mac" : review?.button ?? (row != nil ? "Review" : proposal == nil ? "Try again" : "Review again")
        return Button {
            if needsMac { finish(); onMac?() }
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

    @ViewBuilder private func reviewContent(_ review: WorkflowReview) -> some View {
        Section {
            VStack(alignment: .leading, spacing: 4) {
                Text(verbatim: review.title).font(.headline).accessibilityAddTraits(.isHeader)
                Text(verbatim: review.project).font(.footnote).foregroundStyle(.secondary)
            }.fixedSize(horizontal: false, vertical: true)
        }
        if let rows = review.rows, !rows.isEmpty, rows.allSatisfy({
            ["fact", "note", "step"].contains($0.kind) || ($0.kind == "branch" && $0.routes != nil && $0.after != nil)
        }) {
            let facts = rows.filter { $0.kind == "fact" || $0.kind == "note" }
            let steps = rows.filter { $0.kind == "step" || $0.kind == "branch" }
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
                                    Text(verbatim: steps[i].text).font(.footnote).foregroundStyle(.secondary)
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
        let rows = list.rows.filter { search.isEmpty || ([$0.name, $0.summary] + $0.questions).joined(separator: " ").localizedCaseInsensitiveContains(search) }
        return grouped {
            if list.projects.count > 1 {
                Picker("Project", selection: Binding(get: { list.project }, set: { project in
                    Task { await perform { self.list = try await load(project, 0) } }
                })) {
                    ForEach(list.projects) { project in Text(verbatim: project.name).tag(project.id) }
                }
            }
            if rows.isEmpty { Text(search.isEmpty ? "No workflows yet. Describe one to the Lead." : "No matching workflows.") }
            ForEach([false, true], id: \.self) { template in
                let group = rows.filter { $0.template == template }
                if !group.isEmpty {
                    Section {
                        ForEach(group) { item in
                            Button { choose(item) } label: {
                                HStack {
                                    VStack(alignment: .leading, spacing: 4) {
                                        Text(verbatim: item.name).font(.body.weight(.medium)).fixedSize(horizontal: false, vertical: true)
                                        Text(verbatim: item.summary).foregroundStyle(.secondary).font(.footnote).lineLimit(1)
                                    }
                                    Spacer()
                                    Image(systemName: Vocabulary.Symbols.next).font(.footnote).foregroundStyle(.secondary).accessibilityHidden(true)
                                }.frame(maxWidth: .infinity, minHeight: 52, alignment: .leading).contentShape(Rectangle())
                            }.buttonStyle(.plain).disabled(offline || !canChoose)
                                .accessibilityLabel(Text(verbatim: item.name + ", " + item.summary))
                        }
                    } header: { if template { Text("Templates") } }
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

    private func open() async {
        if let proposal { await requestReview(WorkflowInput(proposal: proposal)) }
        else { await perform { list = try await load(initialProject, 0) } }
    }

    private func perform(_ work: @MainActor () async throws -> Void) async {
        guard !busy, !offline else { return }
        busy = true
        issue = nil
        problem = nil
        defer { busy = false }
        do { try await work() }
        catch let error as WorkflowFieldError where answers.indices.contains(error.field) { issue = error }
        catch WorkflowProblem.mac { needsMac = true }
        catch WorkflowProblem.hiddenText { problem = "Remove hidden characters before reviewing this workflow." }
        catch { problem = proposal == nil ? "Couldn’t verify this workflow. Check your answers and connection." : "Couldn’t verify this draft." }
    }
}
