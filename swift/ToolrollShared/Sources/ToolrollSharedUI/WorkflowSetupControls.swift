import SwiftUI
import ToolrollShared

#if os(iOS)
/// Send. A tap sends; pressing and holding opens the setups beside the button, which stays in view where it is.
public struct SetupSendButton<Label: View>: View {
    private let name: String
    private let current: SendSetup
    private let shortcut: KeyboardShortcut?
    private let inBar: Bool
    private let send: () -> Void
    private let choose: ((SendSetup) -> Void)?
    private let label: Label
    @State private var open = false
    @State private var held = false

    /// `name` is what VoiceOver says for the button. `inBar`: a navigation bar's button, whose menu the system draws.
    public init(_ name: String, current: SendSetup = .automatic, shortcut: KeyboardShortcut? = nil, inBar: Bool = false, send: @escaping () -> Void,
                choose: ((SendSetup) -> Void)?, @ViewBuilder label: () -> Label) {
        self.name = name
        self.current = current
        self.shortcut = shortcut
        self.inBar = inBar
        self.send = send
        self.choose = choose
        self.label = label()
    }

    public var body: some View {
        if let choose {
            Group {
                if inBar {
                    Menu {
                        ForEach(SendSetup.allCases) { choice in
                            Toggle(isOn: Binding(get: { choice == current }, set: { _ in choose(choice) })) {
                                Text(choice.label)
                                Text(choice.detail)
                            }
                        }
                    } label: { label } primaryAction: { send() }
                    .menuOrder(.fixed)
                } else {
                    // Lifting the finger after a hold also ends the button's own press, which must not send.
                    Button { if held { held = false } else { send() } } label: { label }
                        .simultaneousGesture(LongPressGesture(minimumDuration: 0.4).onEnded { _ in
                            held = true
                            open = true
                        })
                        .sensoryFeedback(.impact, trigger: open) { _, now in now }
                        .popover(isPresented: $open, arrowEdge: .bottom) {
                            let list = SetupChoiceList(current: current) { choice in
                                open = false
                                choose(choice)
                            }
                            ViewThatFits(in: .vertical) {
                                list
                                ScrollView { list }
                            }.presentationCompactAdaptation(.popover)
                        }
                        .onChange(of: open) { _, now in if !now { held = false } }
                }
            }
            .accessibilityLabel(name)
            .accessibilityHint("Hold to choose a setup.")
            .accessibilityActions { ForEach(SendSetup.allCases) { choice in Button(choice.label) { choose(choice) } } }
            .keyboardShortcut(shortcut)
        } else {
            Button(action: send) { label }.keyboardShortcut(shortcut).accessibilityLabel(name)
        }
    }
}
#else
public extension View {
    @ViewBuilder func sendSetupMenu(_ send: ((SendSetup) -> Void)?) -> some View {
        if let send {
            HStack(spacing: DesignTokens.spaceXs) {
                self
                SetupArrow(send: send)
            }
        } else { self }
    }
}

private struct SetupArrow: View {
    let send: (SendSetup) -> Void
    @State private var open = false

    var body: some View {
        Button { open = true } label: {
            Image(systemName: "chevron.down")
                .frame(minWidth: DesignTokens.targetDesktop, minHeight: DesignTokens.targetDesktop)
                .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel("Send with setup")
        .accessibilityIdentifier("setup.menu")
        .help("Send with setup")
        .popover(isPresented: $open) {
            SetupChoiceList { choice in
                open = false
                send(choice)
            }
        }
    }
}
#endif

public struct SetupChoiceList: View {
    private let current: SendSetup
    private let send: (SendSetup) -> Void
    public init(current: SendSetup = .automatic, send: @escaping (SendSetup) -> Void) {
        self.current = current
        self.send = send
    }
    public var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            ForEach(SendSetup.allCases) { choice in
                Button { send(choice) } label: {
                    HStack(alignment: .firstTextBaseline, spacing: DesignTokens.spaceSm) {
                        Image(systemName: "checkmark").opacity(choice == current ? 1 : 0).accessibilityHidden(true)
                        VStack(alignment: .leading, spacing: 2) {
                            Text(choice.label)
                            Text(choice.detail).font(.footnote).foregroundStyle(DesignTokens.textSecondaryOpaque)
                        }
                    }
                }
                .buttonStyle(SetupRowStyle())
                .accessibilityLabel(choice.label + ", " + choice.detail)
                .accessibilityAddTraits(choice == current ? .isSelected : [])
                .accessibilityIdentifier("setup.send." + choice.id)
            }
        }
        .padding(DesignTokens.spaceSm)
        #if os(macOS)
        .fixedSize()
        #else
        .frame(minWidth: 280)
        #endif
    }
}

private struct SetupRowStyle: ButtonStyle {
    @State private var hovered = false
    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            #if os(iOS)
            .frame(maxWidth: .infinity, minHeight: DesignTokens.targetTouch, alignment: .leading)
            .padding(.horizontal, DesignTokens.spaceSm).padding(.vertical, DesignTokens.spaceXs)
            #else
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(DesignTokens.spaceSm)
            #endif
            .background(configuration.isPressed || hovered ? DesignTokens.surfaceRaised : .clear,
                        in: RoundedRectangle(cornerRadius: DesignTokens.radiusSm))
            .contentShape(Rectangle())
            .onHover { hovered = $0 }
    }
}
public struct LeadSetupSettings: View {
    private let source: TaskWorkflowSource
    @State private var project: String
    @State private var read: NewTaskOptions?
    @State private var setup = JobSetup()
    @State private var issue: String?
    @State private var password: String?
    @State private var busy = false
    @Environment(\.dismiss) private var dismiss

    public init(source: TaskWorkflowSource) {
        self.source = source
        _project = State(initialValue: source.projects.first?.id ?? "")
    }

    public var body: some View {
        NavigationStack {
            Form {
                if source.projects.isEmpty { Text("Add a project to choose a setup.") }
                else {
                    Picker("Project", selection: $project) {
                        ForEach(source.projects, id: \.id) { item in Text(item.name).tag(item.id) }
                    }
                    if let read {
                        Section {
                            Picker("Planning", selection: $setup.planning) {
                                ForEach(["auto", "preset", "dynamic"], id: \.self) { Text(JobSetup.plan($0)).tag($0) }
                            }
                            Picker("Communication", selection: $setup.communication) {
                                ForEach(["auto", "isolated", "crew"], id: \.self) { Text(JobSetup.chat($0)).tag($0) }
                            }
                        } footer: {
                            Text("A saved workflow, or your choice when sending, comes first.")
                        }.disabled(!read.canChange)
                        if !read.canChange { Text("You don’t have permission to change this project’s default setup.") }
                    } else if issue == nil { ProgressView() }
                    if let issue {
                        Text(issue)
                        Button("Reload") { Task { await load() } }
                    }
                    if password != nil {
                        SecureField("Toolroll password", text: Binding(get: { password ?? "" }, set: { password = $0 }))
                    }
                }
            }.formStyle(.grouped).disabled(busy)
            .navigationTitle("Default setup")
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("Cancel") { dismiss() }.disabled(busy) }
                ToolbarItem(placement: .confirmationAction) {
                    Button("Save") { Task { await save() } }
                        .disabled(busy || read?.canChange != true || setup == (read?.projectSetup ?? JobSetup()))
                }
            }
            .task(id: project) { await load() }
        }.interactiveDismissDisabled(busy)
        #if os(macOS)
        .frame(width: 440, height: 380)
        #endif
    }

    private func load() async {
        let expected = project
        read = nil
        issue = nil
        password = nil
        guard !project.isEmpty else { return }
        do {
            guard let next = try await source.read(expected, nil).newTask else { throw ProposalProblem.unavailable }
            guard !Task.isCancelled, project == expected else { return }
            setup = next.projectSetup ?? JobSetup()
            read = next
        } catch {
            if !Task.isCancelled, project == expected { issue = "Couldn’t load the default setup. Reconnect and reload." }
        }
    }

    private func save() async {
        guard let read, read.canChange, !busy else { return }
        let starts = read.project.compactMap { read.choice($0)?.start }
        guard starts.count == read.project.count else { issue = "Check unavailable workflows in New task first."; return }
        var change = NewTaskOptions.Change(project: project, digest: read.digest, all: false, starts: starts)
        change.setups = ["project": setup]
        busy = true
        defer { busy = false }
        do { try await source.save(change, password ?? ""); dismiss() }
        catch TaskSettingsError.password {
            issue = password == nil ? nil : "Check your password and try again."
            password = ""
        } catch {
            issue = (error as? WorkflowEditError)?.said ?? "Couldn’t save the default setup. Reload and try again."
        }
    }
}
