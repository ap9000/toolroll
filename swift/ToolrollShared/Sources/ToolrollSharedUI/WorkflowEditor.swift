import SwiftUI
import ToolrollShared

struct WorkflowEditor: View {
    @State private var outlines: WorkflowOutlineCache
    private var source: WorkflowEdit { outlines.source }
    let offline: Bool
    let reload: WorkflowSheet.Open?
    let preview: WorkflowSheet.Preview
    let confirm: WorkflowSheet.Confirm
    let save: WorkflowSheet.Save?
    /// Missing where steps can't be said.
    let say: WorkflowSay?
    @State private var picking = false
    /// Kept from words since this opened. No request has been through them.
    @State private var untried: Set<String> = []
    @Environment(\.toolrollThemeColors) private var colors
    @Environment(\.accessibilityReduceMotion) private var still
    /// Where the block being chosen will go.
    @State private var adding: WorkflowEdit.Spot?
    @State private var word: WorkflowWord?
    @State private var showDetails = false
    @State private var replacing = false
    @Environment(\.workflowEditorLabel) private var editorLabel
    let openEditor: (() -> Void)?
    let start: (() -> Void)?
    let close: () -> Void
    let completed: (WorkflowResult) -> Void

    @State private var draft: WorkflowEdit.Draft
    @State private var selected: String?
    @State private var path: [String] = []
    @State private var review: WorkflowReview?
    @State private var busy = false
    private enum Leaving { case close, reload }
    @State private var leaving: Leaving?
    @State private var stale = false
    /// An edit that makes something wrong, or saving with something wrong, said before it is done.
    struct Asked { let title, said, button: String; var destructive = false; let go: () -> Void }
    @State private var asked: Asked?
    @State private var problem: WorkflowEditError?
    @State private var needsMac = false
    #if os(macOS)
    @Environment(\.undoManager) private var undoManager
    @State private var undoTarget = NSObject()
    @FocusState private var onChain: Bool
    @State private var arrowKeys = WorkflowArrows.Keys()
    @Environment(\.colorScheme) private var scheme
    #endif

    init(source: WorkflowEdit, offline: Bool, reload: WorkflowSheet.Open?, preview: @escaping WorkflowSheet.Preview,
         confirm: @escaping WorkflowSheet.Confirm, save: WorkflowSheet.Save?, say: WorkflowSay? = nil, openEditor: (() -> Void)?,
         start: (() -> Void)?, initialSelected: String? = nil, close: @escaping () -> Void, completed: @escaping (WorkflowResult) -> Void) {
        _outlines = State(initialValue: WorkflowOutlineCache(source))
        self.reload = reload
        self.offline = offline
        self.preview = preview
        self.confirm = confirm
        self.save = save
        self.say = say.flatMap { $0.available && source.readOnly == nil && !source.kinds.isEmpty ? $0 : nil }
        self.openEditor = openEditor
        self.start = start
        self.close = close
        self.completed = completed
        _draft = State(initialValue: source.draft)
        #if os(macOS)
        _selected = State(initialValue: initialSelected ?? source.draft.ordered.first?.id)
        #else
        _selected = State(initialValue: initialSelected)
        _path = State(initialValue: initialSelected.map { [$0] } ?? [])
        #endif
    }

    private static let deleting = "delete"
    private var changed: Bool { draft != source.draft }
    private var unkept: Bool { changed || say?.holds == true }
    private var editable: Bool { source.readOnly == nil }
    private var ordered: [WorkflowValue] { draft.ordered }
    private var currentOutline: WorkflowOutline {
        outlines.snapshot(for: draft).outline
    }

    var body: some View {
        Group {
            if source.kinds.isEmpty && !editable {
                NavigationStack {
                    List {
                        Text(restrictedStepsReason).accessibilityIdentifier("workflow.readOnly")
                        ForEach(source.stages, id: \.id) { Text(verbatim: $0.title) }
                        if let openEditor { Button(editorLabel, action: openEditor) }
                    }
                    .navigationTitle(source.name)
                    .toolbar { Button("Done", action: close) }
                }
            } else { layout }
        }
            .interactiveDismissDisabled(unkept || busy)
            .onDisappear { say?.reset() }
            .onChange(of: say?.stale?.said) { if let issue = say?.stale { problem = issue; stale = true } }
            .alert("Discard changes?", isPresented: Binding(get: { leaving != nil }, set: { if !$0 { leaving = nil } }), presenting: leaving) { way in
                Button("Discard changes", role: .destructive) { go(way) }
                Button("Keep editing", role: .cancel) {}
            }
            .modifier(WorkflowAsks(asked: $asked, here: word == nil || Self.onMacApp))
            .onChange(of: draft) {
                if !stale { problem = nil }
                review = nil
                needsMac = false
                say?.follow(source, draft)
            }
            .onChange(of: selected) { showDetails = false }
    }

    private func leave(_ way: Leaving) {
        if unkept { leaving = way } else { go(way) }
    }

    private func go(_ way: Leaving) {
        switch way {
        case .close: close()
        case .reload: refresh()
        }
    }

    #if os(macOS)
    private var layout: some View {
        HStack(spacing: 0) {
            if editable {
                WorkflowTray(edit: source) { add($0, at: nil) }.frame(width: 212).background(panel)
            }
            VStack(alignment: .leading, spacing: 0) {
                HStack(spacing: 8) {
                    TextField("Name", text: $draft.name).textFieldStyle(.plain).font(DesignTokens.typeTitle2).disabled(!editable)
                        .accessibilityLabel("Workflow name").accessibilityIdentifier("workflow.name")
                    leave.keyboardShortcut(.cancelAction)
                    startButton
                    if editable {
                        submitButton.keyboardShortcut("s", modifiers: .command)
                            .buttonStyle(ThemeButtonStyle(compact: false, expand: false, busy: busy))
                    }
                }.padding(16)
                VStack(alignment: .leading, spacing: 8) { notices }.padding(.horizontal, 16)
                canvas
                if say != nil { sayBox.frame(maxWidth: 760).padding(.horizontal, 16).padding(.top, 8).padding(.bottom, 16) }
            }
            .frame(minWidth: 400, maxWidth: .infinity)
            Group {
                if let selected, let step = draft.step(selected) { settings(step).id(selected) } else { startPage }
            }
            .frame(width: 292)
            .frame(maxHeight: .infinity)
            .background(panel)
        }
        .modifier(WorkflowBusy(busy: busy))
        .background(colors.workflowCanvas(scheme))
        .frame(minWidth: 900, idealWidth: 1140, maxWidth: .infinity, minHeight: 560, idealHeight: 720, maxHeight: .infinity)
        .onDisappear { undoManager?.removeAllActions(withTarget: undoTarget) }
    }

    private var panel: Color { scheme == .light ? colors.surfaceCell : colors.surfaceContent }

    private func arrows(_ press: @escaping (KeyPress) -> KeyPress.Result) -> WorkflowArrows.Keys {
        arrowKeys.press = press
        return arrowKeys
    }

    /// Up and Down choose a block. With Option and Command they move it.
    private func key(_ press: KeyPress) -> KeyPress.Result {
        let by = press.key == .upArrow ? -1 : 1
        if press.modifiers.isSuperset(of: [.command, .option]) {
            guard editable, let selected, source.canMove(draft.step(selected) ?? .null),
                  let spot = currentOutline.place(moving: selected, by: by) else { return .ignored }
            move(selected, to: spot)
            return .handled
        }
        let order = currentOutline.order
        let index = (selected.flatMap { order.firstIndex(of: $0) } ?? -1) + by
        selected = index < 0 || order.isEmpty ? nil : order[min(index, order.count - 1)]
        return .handled
    }
    #else
    private var layout: some View {
        NavigationStack(path: $path) {
            canvas
                .background(colors.surfaceWindow)
                .modifier(WorkflowBusy(busy: busy))
                .navigationTitle(draft.name)
                .navigationBarTitleDisplayMode(.inline)
                .toolbar {
                    ToolbarItem(placement: .cancellationAction) { leave }
                    // Always keep Save and Start clearly labeled even when "Say the next step" is active.
                    if say != nil {
                        ToolbarItemGroup(placement: .topBarTrailing) {
                            if start != nil, !source.template { startButton }
                            if editable { submitButton }
                        }
                    }
                }
                .safeAreaInset(edge: .bottom, spacing: 0) { bottomBar }
                .navigationDestination(for: String.self) { id in
                    if let step = draft.step(id) {
                        settings(step)
                            .navigationTitle(source.isNamed(step) ? step.title : source.kind(of: step)?.name ?? step.title)
                            .navigationBarTitleDisplayMode(.inline)
                    } else {
                        startPage.navigationTitle("Workflow").navigationBarTitleDisplayMode(.inline)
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
        .sheet(item: $adding) { library(at: $0) }
        .sheet(item: $word) { word in
            NavigationStack {
                Form { setting(word) }
                    .phoneWorkflowGroups(colors)
                    .navigationTitle(label(word))
                    .navigationBarTitleDisplayMode(.inline)
                    .toolbar { ToolbarItem(placement: .confirmationAction) { Button("Done") { self.word = nil } } }
            }
            .modifier(WorkflowAsks(asked: $asked, here: true))
            .presentationDetents([.medium, .large])
            .presentationDragIndicator(.visible)
        }
        .presentationDetents([.large])
        .presentationDragIndicator(.visible)
    }

    @ViewBuilder private var bottomBar: some View {
        if say != nil { sayBox.padding(.horizontal, 12).padding(.vertical, 8).background(colors.surfaceWindow) }
        else if editable || start != nil {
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
        Button {
            let warnings = [say?.waits == true ? "The new step isn’t kept yet, so it won’t be saved." : nil, currentOutline.warning].compactMap { $0 }
            if warnings.isEmpty { submit(nil) }
            else { asked = Asked(title: "Save it like this?", said: warnings.joined(separator: "\n\n"), button: source.button) { submit(nil) } }
        } label: {
            saveLabel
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

    @ViewBuilder private var saveLabel: some View {
        Text(verbatim: source.button)
    }

    @ViewBuilder private var startButton: some View {
        if let start, !source.template {
            Button("Start", action: start)
                .disabled(offline || busy || changed || stale)
                .accessibilityIdentifier("workflow.start")
        }
    }

    private var canvas: some View {
        let snapshot = outlines.snapshot(for: draft)
        return GeometryReader { space in
            ScrollViewReader { proxy in
                ScrollView {
                    VStack(alignment: .leading, spacing: 12) {
                        #if os(iOS)
                        notices
                        #endif
                        WorkflowChain(edit: source, draft: snapshot.draft, outline: snapshot.outline, selected: selected, selectsStart: Self.onMacApp,
                                      words: WorkflowWords(open: $word) { AnyView(wordPopover($0)) }, actions: chainActions(snapshot),
                                      width: min(max(space.size.width - 32, 120), 760))
                    }
                    .padding(.horizontal, 16).padding(.top, Self.onMacApp ? 4 : 12).padding(.bottom, 40)
                    .frame(maxWidth: .infinity)
                }
                .onChange(of: selected) { _, id in
                    if let id { withAnimation(still ? nil : .easeOut(duration: DesignTokens.motionQuick)) { proxy.scrollTo(id) } }
                }
                .modifier(WorkflowSayInView(say: say, proxy: proxy))
            }
        }
        #if os(macOS)
        .focusable()
        .focusEffectDisabled()
        .focused($onChain)
        .modifier(WorkflowArrows(keys: arrows(key)))
        .onDeleteCommand {
            if editable, !busy, let selected { remove(selected) }
        }
        #endif
    }

    #if os(macOS)
    private static let onMacApp = true
    #else
    private static let onMacApp = false
    #endif

    private func chainActions(_ snapshot: WorkflowOutlineCache.Snapshot) -> WorkflowChainActions {
        return WorkflowChainActions(editable: editable && !source.kinds.isEmpty, select: open, drop: { drag, spot in
            switch drag {
            case .kind(let id):
                guard let kind = source.kinds.first(where: { $0.kind == id }) else { return false }
                return add(kind, at: spot)
            case .step(let id): return move(id, to: spot)
            }
        }, menu: { AnyView(menu($0, currentOutline)) }, adding: $adding, library: { AnyView(library(at: $0)) },
           next: Self.onMacApp ? nil : source.spot(after: selected, in: draft), slot: slot(snapshot.outline), untried: untried,
           canMoveUp: { snapshot.canMove($0, by: -1) },
           canMoveDown: { snapshot.canMove($0, by: 1) },
           moveUp: { stepId in
               if let spot = currentOutline.place(moving: stepId, by: -1) { move(stepId, to: spot) }
           },
           moveDown: { stepId in
               if let spot = currentOutline.place(moving: stepId, by: 1) { move(stepId, to: spot) }
           })
    }

    // MARK: Saying a step

    /// Where a said step goes: where it was asked for while that is there, else after the chosen block, or at the end.
    private func sayingSpot(in outline: WorkflowOutline) -> WorkflowEdit.Spot? {
        let spots = outline.spots
        if let spot = say?.spot, spots.contains(spot) { return spot }
        let spot = source.spot(after: selected, in: draft)
        return spots.first { $0 == spot } ?? spots.last
    }

    private var sayingSpot: WorkflowEdit.Spot? { sayingSpot(in: currentOutline) }

    private func slot(_ outline: WorkflowOutline) -> WorkflowSaySlot? {
        guard let say, say.shows, let spot = sayingSpot(in: outline) else { return nil }
        let enabled = !busy && !offline && !stale
        return WorkflowSaySlot(spot: spot) { joins in
            AnyView(WorkflowSayCard(say: say, source: source, joins: joins, enabled: enabled,
                                    actions: .init(keep: keepSaid, pick: { picking = true }, offer: offer, answer: { say.words = $0; sendWords() })))
        }
    }

    @ViewBuilder private var sayBox: some View {
        if let say {
            WorkflowSayBox(say: say, enabled: !busy && !offline && !stale, picking: $picking, send: sendWords) {
                if let spot = sayingSpot { library(at: spot) { picking = false } }
            }
        }
    }

    private func sendWords() {
        guard let say, !busy, !offline, !stale, let spot = sayingSpot else { return }
        say.send(at: spot) { (source, draft) }
    }

    private func keepSaid() {
        guard let say, !busy, case .made(let made) = say.phase else { return }
        insert(made.draft, made.blocks.map(\.stage.id))
    }

    /// Nothing did it as said, so this kind gets the words to work from.
    private func offer(_ kind: WorkflowEdit.Kind) {
        guard let say, let spot = sayingSpot else { return }
        var stage = kind.defaults
        let id = newID()
        for (key, value) in ["id": id, "kind": kind.kind, "title": kind.name, "instructions": say.said] { stage[key] = .string(value) }
        switch currentOutline.placing([stage], at: spot) {
        case .fits(let new): insert(new, [id])
        case .refused(let why): problem = WorkflowEditError(said: why)
        }
    }

    private func insert(_ new: WorkflowEdit.Draft, _ ids: [String]) {
        let before = draft, back = selected
        say?.reset()
        withAnimation(still ? nil : .easeOut(duration: DesignTokens.motionQuick)) {
            draft = new
            untried.formUnion(ids)
        }
        selected = ids.last
        undoable("Add block", back: back, before)
    }

    private func open(_ id: String?) {
        #if os(macOS)
        selected = id
        onChain = true
        #else
        guard id == nil || !source.kinds.isEmpty else { return }
        selected = id
        path = [id ?? WorkflowChain.startID]
        #endif
    }

    @ViewBuilder private var notices: some View {
        if let reason = source.readOnly {
            Text(verbatim: reason).fixedSize(horizontal: false, vertical: true)
            if source.kinds.isEmpty, let openEditor { Button(editorLabel, action: openEditor).workflowAction() }
        }
        feedback
    }

    private var startPage: some View {
        settingsPage {
            #if os(macOS)
            WorkflowPanelHeading(tile: WorkflowTile(symbol: source.firstBegins(in: draft)[0].symbol, color: "start", side: 36), title: "How it starts", about: "")
            #endif
            group { starts }
            group { summary }
        }
        .disabled(busy)
    }

    private var summary: some View {
        VStack(alignment: .leading, spacing: 12) {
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
            Text(verbatim: problem?.said ?? "This workflow needs a full review.").fixedSize(horizontal: false, vertical: true)
            if let openEditor {
                Text("Your draft stays here. Review the saved workflow separately.").font(DesignTokens.typeFootnote)
                Button(editorLabel, action: openEditor).workflowAction().accessibilityIdentifier("workflow.fullEditor")
            } else {
                Text("The full editor isn’t available on this connection. Your draft stays here.")
            }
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
                say?.reset()
                untried = []
                outlines = WorkflowOutlineCache(latest)
                draft = latest.draft
                selected = ordered.first?.id
            } catch {
                problem = WorkflowEditError(said: "Couldn’t reload. Check your connection and try again.")
            }
        }
    }

    private struct Block: Identifiable {
        let id: Int
        var fields: [(id: Int, field: WorkflowEdit.Field)]
        let title: String?
        var hint: String?
    }

    private func blocks(_ kind: WorkflowEdit.Kind, _ step: WorkflowValue, advanced: Bool) -> [Block] {
        var result: [Block] = []
        for (id, field) in kind.fields.enumerated() where !["title", "kind"].contains(field.path) && field.visible(in: step) && field.isAdvanced == advanced {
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

    private func binding(_ step: WorkflowValue) -> Binding<WorkflowValue> {
        Binding(get: { draft.step(step.id) ?? step }, set: { updated in
            guard let old = draft.step(step.id) else { return }
            var new = draft
            new.replace(updated)
            // Only a change of how it goes on can make another block's place wrong. Words are said on their own block.
            guard !source.leads(updated, like: old) else { draft = new; return }
            change(to: new, "Change where it goes?", "Change")
        })
    }

    /// Makes an edit. One that would make something wrong says what in a sentence first.
    private func change(to new: WorkflowEdit.Draft, _ title: String, _ button: String, destructive: Bool = false,
                        copying: (step: String, to: String)? = nil, _ then: @escaping () -> Void = {}) {
        let make = { draft = new; then() }
        guard let said = currentOutline.consequence(of: new, copying: copying) else { return make() }
        asked = Asked(title: title, said: said, button: button, destructive: destructive, go: make)
    }

    private func nameField(_ step: WorkflowValue) -> some View {
        let binding = binding(step)
        return WorkflowText(label: "Name", text: Binding(get: { binding.wrappedValue["title"]?.text ?? "" },
            set: { binding.wrappedValue["title"] = .string($0) }), identifier: "workflow.field.title")
    }

    private func fields(_ word: WorkflowWord) -> [WorkflowEdit.Field] {
        guard let step = draft.step(word.step) else { return [] }
        return (source.kind(of: step)?.fields ?? []).filter { $0.path == word.path && $0.visible(in: step) }
    }

    private func label(_ word: WorkflowWord) -> String { word.path == "title" ? "Name" : fields(word).first?.label ?? "Setting" }

    @ViewBuilder private func setting(_ word: WorkflowWord) -> some View {
        if let step = draft.step(word.step) {
            if word.path == "title" { nameField(step) }
            let fields = fields(word)
            ForEach(fields.indices, id: \.self) {
                WorkflowSetting(field: fields[$0], value: binding(step), steps: ordered, stepID: step.id)
            }
            .environment(\.workflowFillIns, WorkflowFillIns(edit: source, draft: draft, step: step.id))
        }
    }

    @ViewBuilder private func wordPopover(_ word: WorkflowWord) -> some View {
        let rows = VStack(alignment: .leading, spacing: 8) { setting(word) }.padding(16)
        if fields(word).contains(where: { $0.input == "list" }) { ScrollView { rows }.frame(width: 320, height: 340) }
        else { rows.frame(width: 320) }
    }

    private func settings(_ step: WorkflowValue) -> some View {
        let binding = binding(step)
        let kind = source.kind(of: step)
        let ordered = ordered
        let everyday = kind.map { blocks($0, step, advanced: false) } ?? []
        let details = kind.map { blocks($0, step, advanced: true) } ?? []
        let said = problem?.step == step.id ? problem : nil
        let refused = said?.path == Self.deleting
        let failing = said?.path.flatMap { path in
            (everyday + details).flatMap(\.fields).first { path == $0.field.path || path.hasPrefix($0.field.path + ".") || path.hasPrefix($0.field.path + "[") }?.id
        }
        let failsInDetails = details.flatMap(\.fields).contains { $0.id == failing } || said?.path == "kind"
        func rows(_ block: Block) -> some View {
            ForEach(block.fields, id: \.id) { entry in
                WorkflowSetting(field: entry.field, value: binding, steps: ordered, stepID: step.id).id(entry.id)
                if failing == entry.id, let said { warning(said.said) }
            }
        }
        return ScrollViewReader { proxy in
            settingsPage {
                let about = kind.map { $0.block?.does ?? $0.about } ?? ""
                #if os(macOS)
                WorkflowPanelHeading(tile: WorkflowTile(kind, side: 36), title: source.isNamed(step) ? step.title : kind?.name ?? step.title, about: about)
                #endif
                let own = step["instructions"]?.text ?? ""
                if let kind, !own.isEmpty, !kind.fields.contains(where: { $0.path == "instructions" }) {
                    group(title: "In your words") {
                        Text(verbatim: own).textSelection(.enabled).fixedSize(horizontal: false, vertical: true).accessibilityIdentifier("workflow.said")
                    }
                }
                group(hint: Self.onMacApp ? nil : about) {
                    if let said, failing == nil, !refused { warning(said.said) }
                    nameField(step)
                    if kind == nil { Text("Update Toolroll to edit this step.").foregroundStyle(.secondary) }
                }
                ForEach(everyday) { block in group(title: block.title, hint: block.hint) { rows(block) } }
                if let kind {
                    group {
                        DisclosureGroup(isExpanded: Binding(get: { showDetails || failsInDetails }, set: { showDetails = $0 })) {
                            detailRows {
                                kindButton(step, kind)
                                ForEach(details) { block in
                                    if let title = block.title { heading(title).padding(.top, 4) }
                                    rows(block)
                                    if let hint = block.hint { note(hint) }
                                }
                            }
                        } label: {
                            Text("Details").accessibilityIdentifier("workflow.details")
                                #if os(macOS)
                                .frame(maxWidth: .infinity, alignment: .leading).contentShape(Rectangle())
                                .onTapGesture { showDetails.toggle() }
                                #endif
                        }
                    }
                }
                if editable {
                    group {
                        #if os(macOS)
                        HStack(spacing: 8) {
                            if step["kind"] != .string("done") {
                                Button("Copy") { copy(step.id) }.accessibilityIdentifier("workflow.copy")
                            }
                            moveMenu(step, currentOutline).fixedSize()
                            Spacer()
                            Button("Delete", role: .destructive) { remove(step.id) }.accessibilityIdentifier("workflow.delete")
                        }
                        .padding(.top, 8)
                        #else
                        actions(step, currentOutline)
                        #endif
                        if refused, let said { warning(said.said).id(Self.deleting) }
                    }
                }
            }
            .disabled(!editable || busy)
            .environment(\.workflowFillIns, WorkflowFillIns(edit: source, draft: draft, step: step.id))
            .task(id: said?.said) {
                if let failing { proxy.scrollTo(failing, anchor: .center) }
                else if refused { proxy.scrollTo(Self.deleting) }
            }
        }
    }

    private func note(_ words: String) -> some View {
        Text(verbatim: words).font(DesignTokens.typeFootnote).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
    }

    @ViewBuilder private func detailRows<Rows: View>(@ViewBuilder _ rows: () -> Rows) -> some View {
        #if os(macOS)
        VStack(alignment: .leading, spacing: 12) { rows() }.frame(maxWidth: .infinity, alignment: .leading).padding(.top, 8)
        #else
        rows()
        #endif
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
                    Text(verbatim: kind.name)
                    Image(systemName: "chevron.up.chevron.down").imageScale(.small).accessibilityHidden(true)
                }
                .contentShape(Rectangle())
            }
            #if os(iOS)
            .workflowAction()
            #endif
            .accessibilityLabel(Text(verbatim: label))
            .accessibilityValue(Text(verbatim: kind.name))
            .accessibilityIdentifier("workflow.kind")
            .workflowLibrary(isPresented: $replacing) {
                let outline = currentOutline
                WorkflowStepLibrary(source: source, offers: { outline.offers($0, for: step) }, close: { replacing = false }) { kind, _ in
                    guard kind.kind != step["kind"]?.text else { return }
                    var new = draft
                    new.replace(source.replacingKind(of: step, with: kind))
                    change(to: new, "Change this block?", "Change")
                }
            }
        }
    }

    /// Moving without dragging: one place at a time, or straight to any other.
    @ViewBuilder private func moves(_ step: WorkflowValue, _ outline: WorkflowOutline) -> some View {
        if source.canMove(step) {
            ForEach([-1, 1], id: \.self) { offset in
                if let spot = outline.place(moving: step.id, by: offset) {
                    Button(offset < 0 ? "Move up" : "Move down") { move(step.id, to: spot) }
                        .workflowAction()
                        .accessibilityIdentifier(offset < 0 ? "workflow.moveUp" : "workflow.moveDown")
                }
            }
            moveMenu(step, outline).workflowAction()
        }
    }

    @ViewBuilder private func moveMenu(_ step: WorkflowValue, _ outline: WorkflowOutline) -> some View {
        if source.canMove(step) {
            Menu("Move to") {
                WorkflowBlockMenu {
                    AnyView(ForEach(outline.places(moving: step.id)) { spot in
                        Button { move(step.id, to: spot) } label: { Text(verbatim: spot.after == nil ? "The start" : spot.label) }
                    })
                }
            }
        }
    }

    @ViewBuilder private func menu(_ step: WorkflowValue, _ outline: WorkflowOutline) -> some View {
        if editable {
            #if os(iOS)
            if let spot = outline.spots.first(where: { $0.after == step.id }) { Button("Add a block after") { adding = spot } }
            #endif
            actions(step, outline)
        }
    }

    @ViewBuilder private func actions(_ step: WorkflowValue, _ outline: WorkflowOutline) -> some View {
        if editable {
            moves(step, outline)
            if step["kind"] != .string("done") {
                Button("Copy") { copy(step.id) }
                    .workflowAction()
                    .accessibilityIdentifier("workflow.copy")
            }
            Button("Delete", role: .destructive) { remove(step.id) }
                .foregroundStyle(.red)
                .workflowAction()
                .accessibilityIdentifier("workflow.delete")
        }
    }

    private func library(at spot: WorkflowEdit.Spot, close: (() -> Void)? = nil) -> some View {
        let outline = currentOutline, spots = outline.spots
        return WorkflowStepLibrary(source: source, spots: spots, spot: spots.first { $0.id == spot.id } ?? spot,
                                   fits: { outline.fits($0, at: $1) }, close: close ?? { adding = nil }) { kind, spot in
            say?.dismiss()
            add(kind, at: spot)
        }
    }

    /// Without a place of its own, a block goes after the selected one.
    @discardableResult private func add(_ kind: WorkflowEdit.Kind, at place: WorkflowEdit.Spot?) -> Bool {
        guard let spot = place ?? source.place(for: kind, after: selected, in: draft), currentOutline.fits(kind, at: spot) else {
            problem = WorkflowEditError(said: "Every way through already ends, so there is nowhere to add \(kind.name).")
            return false
        }
        let before = draft, back = selected, id = newID()
        draft.add(kind, id: id, after: spot.after, link: spot.link)
        selected = id
        undoable("Add block", back: back, before)
        return true
    }

    @discardableResult private func move(_ id: String, to spot: WorkflowEdit.Spot) -> Bool {
        guard let moved = currentOutline.moving(id, to: spot) else { return false }
        let before = draft
        draft = moved
        selected = id
        undoable("Move block", back: id, before)
        return true
    }

    private func select(_ id: String) {
        selected = id
        #if os(iOS)
        path = [id]
        #endif
    }

    private func newID() -> String { "step-" + UUID().uuidString.lowercased().prefix(8) }

    private func copy(_ id: String) {
        let before = draft, copy = newID()
        var new = draft
        new.copy(id, id: copy)
        change(to: new, "Copy this block?", "Copy", copying: (id, copy)) {
            selected = copy
            path = []
            undoable("Copy block", back: id, before)
        }
    }

    private func remove(_ id: String) {
        let before = draft
        if let said = source.refusal(deleting: id) {
            problem = WorkflowEditError(step: id, path: Self.deleting, said: said)
            if selected != id || path != [id] { select(id) }
            return
        }
        let successor = draft.step(id)?.next
        var new = draft
        new.delete(id)
        change(to: new, "Delete this block?", "Delete", destructive: true) {
            selected = successor.flatMap { draft.step($0)?.id } ?? ordered.first?.id
            path = []
            undoable("Delete block", back: id, before)
        }
    }

    private func undoable(_ name: String, back id: String?, _ before: WorkflowEdit.Draft) {
        #if os(macOS)
        let after = draft
        undoManager?.registerUndo(withTarget: undoTarget) { _ in
            MainActor.assumeIsolated {
                if draft == after && !busy { draft = before; selected = id }
            }
        }
        undoManager?.setActionName(name)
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

// Reloading replaces the entire cache, even when the server returned the
// same revision with different available actions.
@MainActor final class WorkflowOutlineCache {
    let source: WorkflowEdit
    private var cached: Snapshot?

    init(_ source: WorkflowEdit) { self.source = source }

    func snapshot(for draft: WorkflowEdit.Draft) -> Snapshot {
        if let cached, cached.draft == draft { return cached }
        let next = Snapshot(source, draft)
        cached = next
        return next
    }

    @MainActor final class Snapshot {
        let draft: WorkflowEdit.Draft
        let outline: WorkflowOutline
        private var moves: [String: (up: Bool, down: Bool)] = [:]

        init(_ source: WorkflowEdit, _ draft: WorkflowEdit.Draft) {
            self.draft = draft
            outline = WorkflowOutline(source, draft)
        }

        func canMove(_ id: String, by offset: Int) -> Bool {
            if let pair = moves[id] { return offset < 0 ? pair.up : pair.down }
            let up = outline.place(moving: id, by: -1) != nil
            let down = outline.place(moving: id, by: 1) != nil
            moves[id] = (up, down)
            return offset < 0 ? up : down
        }
    }
}

/// Brings the place for a said step into view, and each thing that becomes of it.
private struct WorkflowSayInView: ViewModifier {
    let say: WorkflowSay?
    let proxy: ScrollViewProxy
    @Environment(\.accessibilityReduceMotion) private var still

    func body(content: Content) -> some View {
        content
            .onChange(of: say?.shows) { show() }
            .onChange(of: say?.phase) { show() }
    }

    private func show() {
        guard say?.shows == true else { return }
        withAnimation(still ? nil : .easeOut(duration: DesignTokens.motionQuick)) { proxy.scrollTo(WorkflowSaySlot.id) }
    }
}

/// Asks before an edit goes through, over whatever is in front.
private struct WorkflowAsks: ViewModifier {
    @Binding var asked: WorkflowEditor.Asked?
    let here: Bool
    func body(content: Content) -> some View {
        content.alert(asked?.title ?? "", isPresented: Binding(get: { here && asked != nil }, set: { if !$0, here { asked = nil } }), presenting: asked) { asked in
            Button(asked.button, role: asked.destructive ? .destructive : nil, action: asked.go)
            Button("Cancel", role: .cancel) {}
        } message: { Text(verbatim: $0.said) }
    }
}

// Written inline, these tell every block that its surroundings changed each time a letter is typed, which in a workflow of
// sixty blocks is most of the work. Here they say so only when it is true.
private struct WorkflowBusy: ViewModifier {
    let busy: Bool
    func body(content: Content) -> some View { content.disabled(busy) }
}

#if os(macOS)
private struct WorkflowArrows: ViewModifier {
    @MainActor final class Keys { var press: (KeyPress) -> KeyPress.Result = { _ in .ignored } }
    let keys: Keys
    func body(content: Content) -> some View {
        content.onKeyPress(keys: [.upArrow, .downArrow], phases: [.down, .repeat]) { keys.press($0) }
    }
}
#endif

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
