import SwiftUI
import ToolrollShared

struct WorkflowEditor: View {
    @State private var source: WorkflowEdit
    let offline: Bool
    let reload: WorkflowSheet.Open?
    let preview: WorkflowSheet.Preview
    let confirm: WorkflowSheet.Confirm
    let save: WorkflowSheet.Save?
    @Environment(\.toolrollThemeColors) private var colors
    @State private var adding = false
    @State private var replacing = false
    let onMac: (() -> Void)?
    let start: (() -> Void)?
    let close: () -> Void
    let completed: (WorkflowResult) -> Void

    @State private var draft: WorkflowEdit.Draft
    @State private var selected: String?
    @State private var path: [String] = []
    @State private var review: WorkflowReview?
    @State private var busy = false
    private enum Leaving { case close, reload, mac }
    @State private var leaving: Leaving?
    @State private var stale = false
    @State private var problem: WorkflowEditError?
    @State private var needsMac = false
    @State private var showAdvanced = false
    #if os(macOS)
    @Environment(\.undoManager) private var undoManager
    @State private var undoTarget = NSObject()
    #endif

    init(source: WorkflowEdit, offline: Bool, reload: WorkflowSheet.Open?, preview: @escaping WorkflowSheet.Preview,
         confirm: @escaping WorkflowSheet.Confirm, save: WorkflowSheet.Save?, onMac: (() -> Void)?,
         start: (() -> Void)?, initialSelected: String? = nil, close: @escaping () -> Void, completed: @escaping (WorkflowResult) -> Void) {
        _source = State(initialValue: source)
        self.reload = reload
        self.offline = offline
        self.preview = preview
        self.confirm = confirm
        self.save = save
        self.onMac = onMac
        self.start = start
        self.close = close
        self.completed = completed
        _draft = State(initialValue: source.draft)
        _selected = State(initialValue: initialSelected ?? source.draft.ordered.first?.id)
    }

    private var changed: Bool { draft != source.draft }
    private var editable: Bool { source.readOnly == nil }
    private var ordered: [WorkflowValue] { draft.ordered }

    var body: some View {
        layout
            .interactiveDismissDisabled(changed || busy)
            .alert("Discard changes?", isPresented: Binding(get: { leaving != nil }, set: { if !$0 { leaving = nil } }), presenting: leaving) { way in
                Button("Discard changes", role: .destructive) { go(way) }
                Button("Keep editing", role: .cancel) {}
            }
            .onChange(of: draft) {
                if !stale { problem = nil }
                review = nil
                needsMac = false
            }
    }

    private func leave(_ way: Leaving) {
        if changed { leaving = way } else { go(way) }
    }

    private func go(_ way: Leaving) {
        switch way {
        case .close: close()
        case .reload: refresh()
        case .mac: onMac?()
        }
    }

    #if os(macOS)
    private var layout: some View {
        VStack(spacing: 0) {
            HSplitView {
                VStack(alignment: .leading, spacing: 12) {
                    summary.padding([.horizontal, .top], 16)
                    List(selection: $selected) {
                        Group {
                            heading("Steps").selectionDisabled()
                            ForEach(ordered, id: \.id) { step in
                                row(step).tag(step.id).contextMenu { actions(step) }
                            }
                            if editable { addRow.selectionDisabled() }
                            heading("Starts").padding(.top, 12).selectionDisabled()
                            starts.selectionDisabled()
                        }
                        .listRowSeparator(.hidden)
                    }
                    .listStyle(.inset)
                    .scrollContentBackground(.hidden)
                    .onDeleteCommand {
                        if editable, !busy, let selected { remove(selected) }
                    }
                }
                .frame(minWidth: 280, idealWidth: 340, maxWidth: 420)
                Group {
                    if let selected, let step = draft.step(selected) { settings(step).id(selected) }
                    else { ContentUnavailableView("No step selected", systemImage: "list.bullet") }
                }
                .frame(minWidth: 420, maxWidth: .infinity, maxHeight: .infinity)
                .background(colors.surfaceContent)
            }
            .disabled(busy)
            Divider()
            HStack(spacing: 12) {
                feedback
                Spacer()
                leave.keyboardShortcut(.cancelAction)
                startButton
                if editable {
                    submitButton.keyboardShortcut("s", modifiers: .command)
                        .buttonStyle(ThemeButtonStyle(compact: false, expand: false, busy: busy))
                }
            }.padding(16)
        }
        .background(colors.surfaceWindow)
        .frame(minWidth: 720, idealWidth: 860, maxWidth: .infinity, minHeight: 560, idealHeight: 660, maxHeight: .infinity)
        .onDisappear { undoManager?.removeAllActions(withTarget: undoTarget) }
    }
    #else
    private var layout: some View {
        NavigationStack(path: $path) {
            List {
                Section {
                    summary
                    feedback
                }
                Section {
                    ForEach(ordered, id: \.id) { step in
                        if source.kinds.isEmpty { row(step) }
                        else {
                            NavigationLink(value: step.id) { row(step) }
                                .accessibilityIdentifier("workflow.step." + step.id)
                                .contextMenu { actions(step) }
                                .accessibilityActions { moves(step) }
                                .swipeActions {
                                    if editable {
                                        Button("Delete", role: .destructive) { remove(step.id) }
                                    }
                                }
                        }
                    }
                    if editable { addRow }
                } header: { heading("Steps") }
                Section { starts } header: { heading("Starts") }
            }
            .phoneWorkflowGroups(colors)
            .disabled(busy)
            .navigationTitle(source.template ? "New workflow" : "Workflow")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { leave }
            }
            .safeAreaInset(edge: .bottom, spacing: 0) { bottomBar }
            .navigationDestination(for: String.self) { id in
                if let step = draft.step(id) {
                    settings(step)
                        .navigationTitle(step.title)
                        .navigationBarTitleDisplayMode(.inline)
                }
            }
            .navigationDestination(isPresented: Binding(get: { review != nil }, set: { if !$0 && !busy { review = nil } })) {
                if let review {
                    List { WorkflowSheet.reviewContent(review) }
                        .phoneWorkflowGroups(colors)
                        .navigationTitle("Review")
                        .navigationBarTitleDisplayMode(.inline)
                        .navigationBarBackButtonHidden(busy)
                        .toolbar {
                            ToolbarItem(placement: .confirmationAction) {
                                Button(review.button) { submit(review) }
                                    .disabled(busy || offline || review.nonce.isEmpty)
                                    .accessibilityIdentifier("workflow.confirm")
                            }
                        }
                }
            }
        }
        .workflowLibrary(isPresented: $adding) { library(after: nil) }
        .presentationDetents([.large])
        .presentationDragIndicator(.visible)
    }

    @ViewBuilder private var bottomBar: some View {
        if editable || start != nil {
            ViewThatFits(in: .horizontal) {
                HStack(spacing: 12) {
                    Spacer(minLength: 0)
                    startButton.buttonStyle(.bordered)
                    if editable { submitButton.buttonStyle(.borderedProminent) }
                }
                VStack(spacing: 8) {
                    if editable { submitButton.buttonStyle(.borderedProminent) }
                    startButton.buttonStyle(.bordered)
                }
            }
            .controlSize(.large)
            .buttonBorderShape(.capsule)
            .frame(maxWidth: .infinity)
            .padding(.horizontal, 16).padding(.vertical, 8)
            .background(colors.surfaceWindow)
        }
    }
    #endif

    private func heading(_ title: String) -> some View {
        Text(verbatim: title).font(DesignTokens.typeHeadline).foregroundStyle(DesignTokens.textPrimary).textCase(nil)
            .accessibilityAddTraits(.isHeader)
    }

    private var leave: some View {
        Button(changed ? "Cancel" : "Done") { leave(.close) }.disabled(busy)
    }

    private var submitButton: some View {
        Button { submit(nil) } label: {
            Text(verbatim: source.button)
                #if os(macOS)
                .lineLimit(1)
                #else
                .multilineTextAlignment(.center)
                #endif
                .opacity(busy ? 0 : 1)
                .overlay { if busy { ProgressView().controlSize(.small) } }
        }
        .disabled(busy || offline || stale || (!source.template && !changed))
        .accessibilityIdentifier("workflow.save")
    }

    @ViewBuilder private var startButton: some View {
        if let start, !source.template {
            Button("Start", action: start)
                .disabled(offline || busy || changed || stale)
                .accessibilityIdentifier("workflow.start")
        }
    }

    private var summary: some View {
        VStack(alignment: .leading, spacing: 12) {
            if let reason = source.readOnly {
                Text(verbatim: reason).fixedSize(horizontal: false, vertical: true)
                if source.kinds.isEmpty, let onMac { Button("Open on your Mac", action: onMac).workflowAction() }
            }
            WorkflowText(label: "Name", text: $draft.name, identifier: "workflow.name").disabled(!editable)
            if source.owners.count > 1 {
                WorkflowLine(label: "Owner") {
                    WorkflowMenu(label: "Owner", selection: $draft.owner, choices: source.owners.map { ($0.value, $0.label) })
                        .disabled(!editable)
                }
            }
        }
    }

    private var starts: some View {
        Text(verbatim: source.starts).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
    }

    @ViewBuilder private var feedback: some View {
        if offline { Text("Reconnect to continue.").foregroundStyle(.secondary) }
        else if needsMac {
            Text(verbatim: problem?.said ?? "This workflow needs a full review on your Mac.").fixedSize(horizontal: false, vertical: true)
            if onMac != nil { Button("Open on your Mac") { leave(.mac) }.workflowAction().accessibilityIdentifier("workflow.mac") }
        } else if let problem, problem.step.flatMap({ draft.step($0) }) == nil {
            Text(verbatim: problem.said).foregroundStyle(.red).fixedSize(horizontal: false, vertical: true)
            if stale {
                Button("Reload") { leave(.reload) }.disabled(busy || reload == nil)
            }
        }
    }

    private func refresh() {
        guard !busy, !offline, let reload else { return }
        busy = true
        Task {
            defer { busy = false }
            do {
                let latest = try await reload(source.project, source.id)
                guard latest.project == source.project, latest.id == source.id else { throw WorkflowProblem.unavailable }
                #if os(macOS)
                undoManager?.removeAllActions(withTarget: undoTarget)
                #endif
                problem = nil
                stale = false
                source = latest
                draft = latest.draft
                selected = ordered.first?.id
            } catch {
                problem = WorkflowEditError(said: "Couldn’t reload. Check your connection and try again.")
            }
        }
    }

    private func row(_ step: WorkflowValue) -> some View {
        let kind = source.kind(of: step)
        return WorkflowStepLabel(symbol: kind?.symbol ?? "list.bullet",
                                 title: step.title.isEmpty ? kind?.label ?? "Step" : step.title,
                                 about: source.summary(of: step)) {
            ForEach(step.branches, id: \.path) { branch in
                route(branch.answer, draft.step(branch.target)?.title ?? (branch.target == "end" ? "End" : "Choose a step"))
            }
            if let target = step["onFail"].flatMap({ draft.step($0.text) }),
               let field = kind?.fields.first(where: { $0.path == "onFail" && $0.visible(in: step) }) {
                route(field.label, target.title)
            }
        }
    }

    private func route(_ answer: String, _ target: String) -> some View {
        Text(verbatim: answer + " → " + target).accessibilityLabel(Text(verbatim: answer + ": " + target))
    }

    private struct Block: Identifiable {
        let id: Int
        var fields: [(id: Int, field: WorkflowEdit.Field)]
        let title: String?
        var hint: String?
    }

    private func blocks(_ kind: WorkflowEdit.Kind, _ step: WorkflowValue, advanced: Bool = false) -> [Block] {
        var result: [Block] = []
        for (id, field) in kind.fields.enumerated()
            where !["title", "kind"].contains(field.path) && field.visible(in: step) && field.isAdvanced == advanced {
            let list = field.input == "list"
            if !list, let last = result.last, last.title == nil, last.hint == nil {
                result[result.count - 1].fields.append((id, field))
                result[result.count - 1].hint = field.hint
            } else {
                result.append(Block(id: id, fields: [(id, field)], title: list ? field.label : nil, hint: field.hint))
            }
        }
        return result
    }

    @ViewBuilder private func group<Rows: View>(title: String? = nil, hint: String? = nil, @ViewBuilder rows: () -> Rows) -> some View {
        #if os(iOS)
        Section { rows() } header: {
            if let title { heading(title) }
        } footer: {
            if let hint { Text(verbatim: hint) }
        }
        #else
        VStack(alignment: .leading, spacing: 8) {
            if let title { heading(title).padding(.top, 4) }
            rows()
            if let hint {
                Text(verbatim: hint).font(DesignTokens.typeFootnote).foregroundStyle(.secondary)
                    .fixedSize(horizontal: false, vertical: true)
            }
        }
        #endif
    }

    private func settings(_ step: WorkflowValue) -> some View {
        let binding = Binding<WorkflowValue>(get: { draft.step(step.id) ?? step }, set: { updated in
            guard let i = draft.stages.firstIndex(where: { $0.id == step.id }) else { return }
            draft.stages[i] = updated
        })
        let kind = source.kind(of: step)
        let primaryBlocks = kind.map { self.blocks($0, step, advanced: false) } ?? []
        let advancedBlocks = kind.map { self.blocks($0, step, advanced: true) } ?? []
        let allBlocks = primaryBlocks + advancedBlocks
        let said = problem?.step == step.id ? problem : nil
        let failing = said?.path.flatMap { path in
            allBlocks.flatMap(\.fields).first { path == $0.field.path || path.hasPrefix($0.field.path + ".") || path.hasPrefix($0.field.path + "[") }?.id
        }
        let failingIsAdvanced = failing != nil && advancedBlocks.flatMap(\.fields).contains { $0.id == failing }
        return ScrollViewReader { proxy in
            settingsPage {
                group {
                    if let said, failing == nil { warning(said.said) }
                    WorkflowText(label: "Name", text: Binding(get: { binding.wrappedValue["title"]?.text ?? "" },
                        set: { binding.wrappedValue["title"] = .string($0) }), identifier: "workflow.field.title")
                    if let kind { kindButton(step, kind) }
                    else { Text("Update Toolroll to edit this step.").foregroundStyle(.secondary) }
                }
                ForEach(primaryBlocks) { block in
                    group(title: block.title, hint: block.hint) {
                        ForEach(block.fields, id: \.id) { entry in
                            WorkflowSetting(field: entry.field, value: binding, steps: ordered, stepID: step.id)
                                .id(entry.id)
                            if failing == entry.id, let said { warning(said.said) }
                        }
                    }
                }
                if !advancedBlocks.isEmpty {
                    group {
                        DisclosureGroup("Advanced", isExpanded: Binding(
                            get: { showAdvanced || failingIsAdvanced },
                            set: { showAdvanced = $0 }
                        )) {
                            ForEach(advancedBlocks) { block in
                                VStack(alignment: .leading, spacing: 8) {
                                    if let title = block.title { heading(title).padding(.top, 4) }
                                    ForEach(block.fields, id: \.id) { entry in
                                        WorkflowSetting(field: entry.field, value: binding, steps: ordered, stepID: step.id)
                                            .id(entry.id)
                                        if failing == entry.id, let said { warning(said.said) }
                                    }
                                    if let hint = block.hint {
                                        Text(verbatim: hint).font(DesignTokens.typeFootnote).foregroundStyle(.secondary)
                                            .fixedSize(horizontal: false, vertical: true)
                                    }
                                }
                            }
                        }
                        .accessibilityIdentifier("workflow.advanced")
                    }
                }
                if editable { group { actions(step) } }
            }
            .disabled(!editable || busy)
            .task(id: failing) {
                if let failing { proxy.scrollTo(failing, anchor: .center) }
            }
        }
    }

    private func settingsPage<Rows: View>(@ViewBuilder rows: () -> Rows) -> some View {
        #if os(iOS)
        Form { rows() }.phoneWorkflowGroups(colors)
        #else
        ScrollView {
            VStack(alignment: .leading, spacing: 12) { rows() }
                .frame(maxWidth: .infinity, alignment: .leading)
                .padding(16)
        }
        #endif
    }

    private func warning(_ words: String) -> some View {
        Text(verbatim: words).font(DesignTokens.typeFootnote).foregroundStyle(.red)
            .fixedSize(horizontal: false, vertical: true)
    }

    private func kindButton(_ step: WorkflowValue, _ kind: WorkflowEdit.Kind) -> some View {
        let label = kind.fields.first { $0.path == "kind" }?.label ?? "What happens here"
        return WorkflowLine(label: label) {
            Button { replacing = true } label: {
                HStack(spacing: 4) {
                    Text(verbatim: kind.label)
                    Image(systemName: "chevron.up.chevron.down").imageScale(.small).accessibilityHidden(true)
                }
                .contentShape(Rectangle())
            }
            #if os(iOS)
            .workflowAction()
            #endif
            .accessibilityLabel(Text(verbatim: label))
            .accessibilityValue(Text(verbatim: kind.label))
            .accessibilityIdentifier("workflow.kind")
            .workflowLibrary(isPresented: $replacing) {
                WorkflowStepLibrary(source: source, close: { replacing = false }) { kind, _ in
                    guard let index = draft.stages.firstIndex(where: { $0.id == step.id }),
                          kind.kind != step["kind"]?.text else { return }
                    draft.stages[index] = source.replacingKind(of: step, with: kind)
                }
            }
        }
    }

    @ViewBuilder private func moves(_ step: WorkflowValue) -> some View {
        if editable {
            ForEach([-1, 1], id: \.self) { offset in
                if canMove(step, offset) {
                    Button(offset < 0 ? "Move up" : "Move down") { draft.move(step.id, by: offset) }
                        .workflowAction()
                }
            }
        }
    }

    private func canMove(_ step: WorkflowValue, _ offset: Int) -> Bool {
        let steps = ordered
        guard let i = steps.firstIndex(where: { $0.id == step.id }), steps.indices.contains(i + offset),
              source.kind(of: steps[max(i, i + offset)])?.acceptsNext == true else { return false }
        return draft.canMove(step.id, by: offset)
    }

    @ViewBuilder private func actions(_ step: WorkflowValue) -> some View {
        if editable {
            moves(step)
            Button("Delete step", role: .destructive) { remove(step.id) }
                .foregroundStyle(.red)
                .workflowAction()
                .accessibilityIdentifier("workflow.delete")
        }
    }

    private var addRow: some View {
        Button { adding = true } label: {
            HStack(spacing: 8) {
                WorkflowStepIcon(symbol: "plus")
                Text("Add step")
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            .contentShape(Rectangle())
        }
        .workflowAction()
        .accessibilityIdentifier("workflow.add")
        #if os(macOS)
        .workflowLibrary(isPresented: $adding) { library(after: selected) }
        #endif
    }

    private func library(after id: String?) -> some View {
        WorkflowStepLibrary(source: source, spots: source.spots(in: draft),
                            spot: source.spot(after: id, in: draft), close: { adding = false }) { kind, spot in
            let id = "step-" + UUID().uuidString.lowercased().prefix(8)
            draft.add(kind, id: id, after: spot?.after, link: spot?.link ?? "next")
            select(id)
        }
    }

    private func select(_ id: String) {
        selected = id
        #if os(iOS)
        path = [id]
        #endif
    }

    private func remove(_ id: String) {
        #if os(macOS)
        let before = draft
        #endif
        let successor = draft.step(id)?.next
        draft.delete(id)
        selected = successor.flatMap { draft.step($0)?.id } ?? ordered.first?.id
        path = []
        #if os(macOS)
        let after = draft
        undoManager?.registerUndo(withTarget: undoTarget) { _ in
            MainActor.assumeIsolated {
                if draft == after && !busy { draft = before; selected = id }
            }
        }
        undoManager?.setActionName("Delete step")
        #endif
    }

    private func submit(_ reviewed: WorkflowReview?) {
        guard !busy, !offline, editable, !stale, source.template || changed else { return }
        busy = true
        problem = nil
        needsMac = false
        let input = WorkflowInput(source, draft: draft)
        Task {
            defer { busy = false }
            do {
                if let save {
                    completed(try await save(input))
                } else if let reviewed {
                    guard review?.nonce == reviewed.nonce, review?.digest == reviewed.digest else { return }
                    completed(try await confirm(input, reviewed))
                } else {
                    let result = try await preview(input)
                    guard input.edit == draft else { return }
                    review = result
                }
            } catch {
                review = nil
                if let issue = error as? WorkflowEditError {
                    problem = issue
                    needsMac = issue.onMac
                    stale = issue.path == "revision" || issue.said.contains("Reload to see their changes")
                    if let id = issue.step, draft.step(id) != nil { select(id) }
                } else if case WorkflowProblem.mac = error {
                    needsMac = true
                } else {
                    problem = WorkflowEditError(said: "Couldn’t verify this workflow. Check your connection and try again.")
                }
            }
        }
    }
}

extension View {
    func workflowLibrary<Library: View>(isPresented: Binding<Bool>, @ViewBuilder content: @escaping () -> Library) -> some View {
        #if os(macOS)
        popover(isPresented: isPresented, content: content)
        #else
        sheet(isPresented: isPresented, content: content)
        #endif
    }

    func workflowAction() -> some View {
        #if os(iOS)
        buttonStyle(.borderless).frame(minHeight: 28)
        #else
        buttonStyle(.borderless).tint(.accentColor).frame(minHeight: 28)
        #endif
    }

    #if os(iOS)
    func phoneWorkflowGroups(_ colors: ThemeColors) -> some View {
        listStyle(.insetGrouped)
            .listSectionSpacing(20)
            .contentMargins(.top, 8, for: .scrollContent)
            .scrollContentBackground(.hidden)
            .background(colors.surfaceWindow)
            .scrollDismissesKeyboard(.interactively)
    }
    #endif
}
