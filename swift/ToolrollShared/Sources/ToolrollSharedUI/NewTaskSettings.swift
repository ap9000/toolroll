import SwiftUI
import ToolrollShared

@MainActor public struct TaskWorkflowSource {
    public typealias Read = @MainActor (String, Int?) async throws -> WorkflowPresetsResponse
    public typealias Save = @MainActor (NewTaskOptions.Change, String) async throws -> Void
    public let projects: [(id: String, name: String)]
    public let read: Read
    let save: Save

    public init(projects: [(String, String)], read: @escaping Read, save: @escaping Save) {
        self.projects = projects
        self.read = read
        self.save = save
    }

    public static func demo(_ projects: [(String, String)]) -> Self {
        Self(projects: projects, read: { project, _ in
            let index = projects.firstIndex { $0.0 == project } ?? 0
            return WorkflowPresetsResponse(presets: [], newTask: DemoTaskOptions.shared.read(project, index: index))
        }, save: { change, _ in DemoTaskOptions.shared.save(change) })
    }
}

@MainActor @Observable public final class TaskWorkflowSelection {
    var options: NewTaskOptions?
    var legacy: [WorkflowPresetSummary] = []
    var failed = false
    var unavailable = false
    var selected: String?
    private var loaded: String?
    private var lastLoaded: String?
    private var request = UUID()
    public init(_ initial: String? = nil) { selected = initial }

    public func ready(_ project: String?) -> Bool {
        guard let project, loaded == project, !failed else { return false }
        if let options { return options.choice(selected)?.start != nil }
        return selected == nil || legacy.contains { $0.id == selected }
    }

    public var requiresWorkflow: Bool {
        let selectedSetup = options?.choice(selected)?.setup
        let project = options?.projectSetup
        let plan = selectedSetup?.planning == "auto" ? project?.planning : selectedSetup?.planning ?? project?.planning
        let chat = selectedSetup?.communication == "auto" ? project?.communication : selectedSetup?.communication ?? project?.communication
        return plan == "dynamic" || plan == "preset" || chat == "crew"
    }

    public var preset: WorkflowPresetSummary? {
        if let options { return options.choice(selected)?.preset }
        return legacy.first { $0.id == selected }
    }

    public func load(_ source: TaskWorkflowSource, project: String, reset: Bool = false) async {
        failed = false
        let ticket = UUID()
        request = ticket
        let previous = lastLoaded
        loaded = nil
        do {
            let reply = try await source.read(project, nil)
            guard request == ticket, !Task.isCancelled else { return }
            let read = reply.feature == NewTaskOptions.feature ? reply.newTask : nil
            unavailable = false
            if reset || previous != project && (previous != nil || selected == nil) {
                selected = read?.initial
            } else if let read, let selected, read.choice(selected)?.start == nil {
                unavailable = !read.offered.contains(selected)
                self.selected = nil
            }
            options = read
            legacy = reply.presets
            lastLoaded = project
            loaded = project
        } catch { if request == ticket, !Task.isCancelled { failed = true } }
    }

    func showing(_ project: String) -> Bool { loaded == project }
}

#if os(iOS)
private let rowHeight = DesignTokens.targetTouch
#else
private let rowHeight = DesignTokens.targetDesktop
#endif

public struct TaskWorkflowField: View {
    let source: TaskWorkflowSource
    let project: String
    @Bindable var selection: TaskWorkflowSelection
    let customize: ((WorkflowPresetSummary) -> Void)?
    @State private var settings = false
    @State private var more = false
    @Environment(\.toolrollThemeColors) private var colors

    public init(_ selection: TaskWorkflowSelection, project: String, source: TaskWorkflowSource,
                customize: ((WorkflowPresetSummary) -> Void)?) {
        self.selection = selection
        self.project = project
        self.source = source
        self.customize = customize
    }

    public var body: some View {
        VStack(alignment: .leading, spacing: DesignTokens.spaceSm) {
            if selection.failed {
                Text("Couldn’t load workflows.")
                Button("Try again") { Task { await selection.load(source, project: project) } }
            } else if !selection.showing(project) {
                ProgressView()
            } else if let options = selection.options {
                let offered = options.offered.compactMap(options.choice)
                let active = options.choice(selection.selected)
                if let active, let setup = active.setup?.chosen {
                    Text(setup + " · From " + active.name).font(.footnote).foregroundStyle(.secondary)
                } else if let setup = options.projectSetup?.chosen {
                    Text(setup + " · Project default").font(.footnote).foregroundStyle(.secondary)
                }
                let available = offered.filter { $0.start != nil }
                let alternatives = offered.count == 1 || available.isEmpty
                if selection.unavailable {
                    Label("That workflow is unavailable. Choose another.", systemImage: "exclamationmark.triangle")
                } else if let issue = offered.first(where: { $0.problem != nil })?.problem {
                    Label(issue, systemImage: "exclamationmark.triangle").font(DesignTokens.typeCallout)
                }
                let choices = alternatives ? options.choices.filter { $0.start != nil } : available
                ScrollView(.horizontal, showsIndicators: false) {
                    HStack(spacing: DesignTokens.spaceSm) {
                        ForEach(choices) { item in
                            let selected = item.id == selection.selected
                            let fill: Color = selected ? colors.tint.opacity(0.14) : colors.surfaceField
                            let stroke: Color = selected ? colors.tint.opacity(0.55) : DesignTokens.separator.opacity(0.45)
                            Button {
                                selection.unavailable = false
                                selection.selected = item.id
                            } label: {
                                HStack(spacing: DesignTokens.spaceXs) {
                                    if selected {
                                        Image(systemName: "checkmark")
                                            .font(.system(size: 10.5, weight: .bold))
                                            .foregroundStyle(colors.tint)
                                    }
                                    Text(verbatim: item.label).lineLimit(1)
                                }
                                .font(DesignTokens.typeCallout.weight(selected ? .medium : .regular))
                                .foregroundStyle(selected ? DesignTokens.textPrimary : DesignTokens.textSecondary)
                                .padding(.horizontal, DesignTokens.spaceMd)
                                .frame(minHeight: rowHeight)
                                .background(fill, in: RoundedRectangle(cornerRadius: DesignTokens.radiusMd, style: .continuous))
                                .overlay {
                                    RoundedRectangle(cornerRadius: DesignTokens.radiusMd, style: .continuous)
                                        .strokeBorder(stroke, lineWidth: selected ? 1 : 0.75)
                                }
                                .contentShape(Rectangle())
                            }
                            .buttonStyle(.plain)
                            .accessibilityIdentifier("workflow.pick." + item.id)
                            .accessibilityAddTraits(selected ? .isSelected : [])
                        }
                    }
                }
                let summary = active.flatMap { $0.warning == nil ? $0.summary : $0.line } ?? ""
                let hasOptions = options.canChange || (alternatives && options.next != nil) || (selection.preset != nil && customize != nil)
                if !hasOptions {
                    if !summary.isEmpty { Text(verbatim: summary).font(DesignTokens.typeFootnote) }
                } else {
                    Menu {
                        if alternatives, options.next != nil { Button("More workflows…") { more = true } }
                        if let preset = selection.preset, let customize {
                            Divider()
                            Button("Customize steps…") { customize(preset) }
                        }
                        if options.canChange {
                            Divider()
                            Button("Choose what’s offered…") { settings = true }
                        }
                    } label: {
                        HStack {
                            Text(verbatim: summary.isEmpty ? "Workflow options" : summary).multilineTextAlignment(.leading)
                                .fixedSize(horizontal: false, vertical: true)
                            Spacer(minLength: DesignTokens.spaceSm)
                            Image(systemName: "chevron.up.chevron.down").font(DesignTokens.typeCaption)
                        }
                        .foregroundStyle(DesignTokens.textPrimary).frame(minHeight: rowHeight)
                    }
                    #if os(macOS)
                    .menuStyle(.borderlessButton)
                    .menuIndicator(.hidden)
                    #endif
                    .accessibilityIdentifier("newTask.workflow")
                }
            } else if !selection.legacy.isEmpty {
                WorkflowPresetPicker(presets: selection.legacy, selectedPresetId: $selection.selected, onCustomize: customize)
            }
        }
        .sheet(isPresented: $settings) {
            NewTaskSettings(source: source, project: project, saved: {
                Task { await selection.load(source, project: project, reset: true) }
            })
        }
        .sheet(isPresented: $more) {
            NewTaskSettings(source: source, project: project, pick: { read, id in
                selection.unavailable = false
                selection.options = read
                selection.selected = id
            })
        }
    }
}

public struct NewTaskSettings: View {
    @Environment(\.dismiss) private var dismiss
    @Environment(\.accessibilityReduceMotion) private var reduced
    let source: TaskWorkflowSource
    let saved: () -> Void
    let pick: ((NewTaskOptions, String) -> Void)?
    @State private var project: String
    @State private var all: Bool
    @State private var options: NewTaskOptions?
    @State private var selected = [String]()
    @State private var issue: String?
    @State private var busy = false
    @State private var password: String?
    @State private var reload = 0

    public init(source: TaskWorkflowSource, project: String? = nil, pick: ((NewTaskOptions, String) -> Void)? = nil,
                saved: @escaping () -> Void = {}) {
        self.source = source
        self.saved = saved
        self.pick = pick
        _project = State(initialValue: project ?? source.projects.first?.id ?? "")
        _all = State(initialValue: project == nil)
    }

    public var body: some View {
        NavigationStack {
            List {
                if project.isEmpty { Text("Add a project first.") }
                else if let read = options {
                    if pick == nil {
                        Picker("Apply to", selection: Binding(get: { all ? "" : project }, set: { id in
                            password = nil
                            all = id.isEmpty
                            if !all { project = id }
                            options = nil
                            reload += 1
                        })) {
                            Text("All projects").tag("")
                            ForEach(source.projects, id: \.id) { item in Text(item.name).tag(item.id) }
                        }
                        .pickerStyle(.menu)
                    }
                    if pick == nil && !read.canChange {
                        Text("Only a workspace operator can change New task.")
                    } else {
                        rows(read)
                    }
                } else if issue == nil { ProgressView() }
            }
            .safeAreaInset(edge: .bottom) {
                if issue != nil || password != nil {
                    VStack(alignment: .leading) {
                        if let issue {
                            Text(issue)
                            Button("Reload") { reload += 1 }
                        }
                        if password != nil {
                            SecureField("Toolroll password", text: Binding(get: { password ?? "" }, set: { password = $0 }))
                        }
                    }.padding().frame(maxWidth: .infinity, alignment: .leading).background(.bar)
                }
            }
            .navigationTitle(pick == nil ? "New task" : "Choose a workflow")
            #if os(iOS)
            .navigationBarTitleDisplayMode(.inline)
            #endif
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("Cancel") { dismiss() } }
                if pick == nil, let read = options, read.canChange {
                    ToolbarItem(placement: .confirmationAction) {
                        Button("Save") { Task { await save(read) } }
                            .disabled(selected.contains { read.choice($0)?.start == nil } || selected == (all ? read.all : read.project))
                    }
                }
            }
            .disabled(busy)
            .task(id: reload) { if !project.isEmpty { await load() } }
        }
        .interactiveDismissDisabled(busy)
        #if os(macOS)
        .frame(width: 480, height: 520)
        #endif
    }

    @ViewBuilder private func rows(_ read: NewTaskOptions) -> some View {
        if pick == nil {
            Section {
                Button {
                    selected = []
                } label: {
                    HStack {
                        Text(all ? "Use original choices" : "Same as all projects")
                        Spacer()
                        if selected.isEmpty { Image(systemName: "checkmark") }
                    }.frame(minHeight: rowHeight).contentShape(Rectangle())
                }.buttonStyle(.plain).accessibilityAddTraits(selected.isEmpty ? .isSelected : [])
            }
            Section("First choice opens by default") {
                ForEach(selected, id: \.self) { id in
                    if let item = read.choice(id) { row(item, read, checked: true) }
                }.onMove { from, to in selected.move(fromOffsets: from, toOffset: to) }
            }
        }
        Section {
            ForEach(read.choices.filter { !selected.contains($0.id) }) { item in row(item, read, checked: false) }
            if let next = read.next { Button("Show more") { Task { await load(next) } } }
        }
        .animation(reduced ? nil : .smooth(duration: DesignTokens.motionQuick), value: selected)
        if all, let name = source.projects.first(where: { $0.id == project })?.name,
           read.choices.contains(where: { $0.id.hasPrefix("saved-") }) {
            Text("Saved workflows only run in their own project. Showing workflows from \(name).")
                .font(DesignTokens.typeFootnote).foregroundStyle(DesignTokens.textSecondary)
        }
    }

    private func row(_ item: NewTaskOptions.Choice, _ read: NewTaskOptions, checked: Bool) -> some View {
        HStack {
            Button {
                issue = nil
                if let pick { pick(read, item.id); dismiss() }
                else if checked { selected.removeAll { $0 == item.id } }
                else if selected.count < read.limit { selected.append(item.id) }
                else { issue = "Choose up to \(read.limit) workflows." }
            } label: {
                HStack {
                    VStack(alignment: .leading, spacing: DesignTokens.spaceXs) {
                        Text(verbatim: item.label)
                        if let text = item.problem ?? (item.summary.isEmpty ? nil : item.summary) {
                            Text(verbatim: text).font(DesignTokens.typeFootnote).foregroundStyle(DesignTokens.textSecondary)
                        }
                    }.fixedSize(horizontal: false, vertical: true)
                    Spacer()
                    if checked { Image(systemName: "checkmark").foregroundStyle(DesignTokens.tintAction) }
                }.frame(minHeight: rowHeight).contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .disabled(!checked && item.start == nil)
            .accessibilityAddTraits(checked ? .isSelected : [])
            .accessibilityIdentifier("newTask.\(item.id)")
            if checked, let index = selected.firstIndex(of: item.id), selected.count > 1 {
                Menu {
                    Button("Move up") { move(index, -1) }.disabled(index == 0)
                    Button("Move down") { move(index, 1) }.disabled(index + 1 == selected.count)
                } label: { Image(systemName: "line.3.horizontal").frame(minWidth: rowHeight, minHeight: rowHeight) }
                .accessibilityLabel("Reorder \(item.name)")
                .accessibilityAdjustableAction { move(index, $0 == .increment ? -1 : 1) }
            }
        }
    }

    private func move(_ index: Int, _ delta: Int) {
        if selected.indices.contains(index + delta) { selected.swapAt(index, index + delta) }
    }

    private func load(_ before: Int? = nil) async {
        issue = nil
        busy = true
        defer { busy = false }
        do {
            let response = try await source.read(project, before)
            try Task.checkCancellation()
            guard response.feature == NewTaskOptions.feature, let read = response.newTask else {
                issue = "Update Toolroll to choose workflows."
                return
            }
            if before != nil, var current = options {
                guard read.digest == current.digest else { issue = "New task changed. Reload before saving."; return }
                current.choices += read.choices.filter { current.choice($0.id) == nil }
                current.next = read.next
                options = current
            } else {
                options = read
                if pick == nil { selected = all ? read.all : read.project }
            }
        } catch { issue = "Couldn’t load workflows." }
    }

    private func save(_ read: NewTaskOptions) async {
        busy = true
        defer { busy = false }
        let starts = selected.compactMap { read.choice($0)?.start }
        guard starts.count == selected.count else { return }
        let change = NewTaskOptions.Change(project: project, digest: read.digest, all: all, starts: starts)
        do {
            try await source.save(change, password ?? "")
            saved()
            dismiss()
        } catch TaskSettingsError.password {
            issue = password == nil ? nil : "Check your password and try again."
            password = ""
        } catch { issue = (error as? WorkflowEditError)?.said ?? error.localizedDescription }
    }
}

public enum TaskSettingsError: Error { case password }
