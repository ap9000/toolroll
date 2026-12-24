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
    @State private var details = false
    @State private var answers: [String] = []
    @State private var review: WorkflowReview?
    @State private var target: WorkflowInput?
    @State private var result: WorkflowResult?
    @State private var search = ""
    @State private var busy = false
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
            Group {
                if let result {
                    Text(verbatim: result.said).font(.headline).padding().accessibilityIdentifier("workflow.success")
                } else if needsMac {
                    VStack {
                        Text("This workflow needs a full review.")
                        Button("Open on your Mac") { finish(); onMac?() }.frame(minHeight: 44)
                    }
                } else if let review, let target {
                    ScrollView {
                        VStack(alignment: .leading, spacing: 16) {
                            Text(verbatim: review.title).font(.title2.bold())
                            Text(verbatim: review.project).foregroundStyle(.secondary)
                            ForEach(review.lines.indices, id: \.self) { i in
                                Text(verbatim: review.lines[i]).fixedSize(horizontal: false, vertical: true)
                            }
                            feedback
                            Button(review.button) {
                                Task {
                                    await perform {
                                        do { result = try await confirm(target, review) }
                                        catch { self.review = nil; throw error }
                                    }
                                }
                            }
                                .buttonStyle(.borderedProminent).controlSize(.large)
                                .disabled(busy || offline || review.nonce.isEmpty)
                                .accessibilityIdentifier("workflow.confirm")
                            if let dismissDraft {
                                Button("Dismiss draft") { finish(); dismissDraft() }.disabled(busy || offline)
                            }
                        }.frame(maxWidth: .infinity, alignment: .leading).padding()
                    }
                } else if let row {
                    Form {
                        Text(verbatim: row.name).font(.headline)
                        if details {
                            Text(verbatim: row.detail ?? row.summary)
                            ForEach(row.questions.indices, id: \.self) { i in Text(verbatim: row.questions[i]) }
                            Button("Use workflow") { choose(row) }.disabled(!canChoose)
                        } else {
                            ForEach(row.questions.indices, id: \.self) { i in
                                Section { TextField("Answer", text: $answers[i], axis: .vertical)
                                    .accessibilityIdentifier("workflow.answer.\(i)") } header: { Text(verbatim: row.questions[i]) }
                            }
                            Button("Review") { reviewRow(row) }.buttonStyle(.borderedProminent)
                                .disabled(answers.first?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty == true)
                        }
                        feedback
                    }.formStyle(.grouped).disabled(busy || offline)
                } else if let list {
                    catalog(list)
                } else {
                    VStack {
                        feedback
                        if problem != nil {
                            Button(proposal == nil ? "Try again" : "Review again") { Task { await open() } }
                                .disabled(busy || offline)
                        }
                    }
                }
            }
            .navigationTitle(row == nil && proposal == nil ? "Workflows" : Vocabulary.Verbs.workflow)
            #if os(iOS)
            .navigationBarTitleDisplayMode(.inline)
            #endif
            .toolbar {
                if row != nil && result == nil {
                    ToolbarItem(placement: .cancellationAction) {
                        Button("Back") {
                            if review != nil && row?.questions.isEmpty == false { review = nil } else { row = nil; review = nil }
                            needsMac = false
                            problem = nil
                        }.disabled(busy)
                    }
                }
                ToolbarItem(placement: .confirmationAction) { Button("Done") { finish() }.disabled(busy) }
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
        .frame(width: close == nil ? 520 : nil, height: close == nil ? 560 : nil)
        #else
        .presentationDetents(review == nil ? [.medium, .large] : [.large])
        #endif
    }

    @ViewBuilder private var feedback: some View {
        if offline { Text("Reconnect to continue.").foregroundStyle(.secondary) }
        else if let problem { Text(verbatim: problem).foregroundStyle(.red) }
        else if busy { ProgressView() }
    }

    private func catalog(_ list: WorkflowList) -> some View {
        let rows = list.rows.filter { search.isEmpty || ($0.name + " " + $0.summary).localizedCaseInsensitiveContains(search) }
        return List {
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
                    Section(template ? "Templates" : "Saved") {
                        ForEach(group) { item in
                            HStack {
                                Button { choose(item) } label: {
                                    VStack(alignment: .leading, spacing: 4) {
                                        Text(verbatim: item.name).fontWeight(.medium)
                                        Text(verbatim: item.summary).foregroundStyle(.secondary).font(.footnote).lineLimit(1)
                                        Text(verbatim: item.state).font(.footnote)
                                    }.frame(maxWidth: .infinity, minHeight: 44, alignment: .leading).contentShape(Rectangle())
                                }.buttonStyle(.plain).disabled(offline || !canChoose)
                                Button { row = item; details = true } label: {
                                    Text("Details").frame(minWidth: 56, minHeight: 44).contentShape(Rectangle())
                                }.buttonStyle(.borderless).accessibilityLabel("Details for " + item.name)
                            }
                        }
                    }
                }
            }
            if list.more, let offset = list.offset {
                Button("More workflows") { Task { await perform { self.list = list.appending(try await load(list.project, offset)) } } }
            }
            feedback
        }.searchable(text: $search, prompt: "Search workflows").disabled(busy)
    }

    private func choose(_ item: WorkflowList.Row) {
        answers = item.answers
        details = false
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
        problem = nil
        defer { busy = false }
        do { try await work() }
        catch WorkflowProblem.mac { needsMac = true }
        catch WorkflowProblem.hiddenText { problem = "Remove hidden characters before reviewing this workflow." }
        catch { problem = proposal == nil ? "Couldn’t verify this workflow. Check your answers and connection." : "Couldn’t verify this draft." }
    }
}
