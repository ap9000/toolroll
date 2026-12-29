import SwiftUI
import ToolrollShared

public struct TaskRecoveryButton: View {
    private let request: StepRecovery
    private let submit: (TaskRecovery) -> Void
    @State private var showing = false
    @State private var draft: TaskRecovery

    public init(_ request: StepRecovery, submit: @escaping (TaskRecovery) -> Void) {
        self.request = request
        self.submit = submit
        _draft = State(initialValue: TaskRecovery(request))
    }

    public var body: some View {
        Group {
            switch request.kind {
            case "route":
                Button("Choose builder") { showing = true }.accessibilityIdentifier("task.route")
            case "place":
                Button("Choose project") { showing = true }.accessibilityIdentifier("task.place")
            case "initial":
                Button("Request plan") { submit(draft) }.accessibilityIdentifier("task.requestPlan")
            case "retry":
                Button("Retry build") { submit(draft) }.accessibilityIdentifier("task.retry")
            case "recheck":
                Button("Check again") { submit(draft) }.accessibilityIdentifier("task.recheck")
            case "unlink":
                Button("Stop waiting") { showing = true }.accessibilityIdentifier("task.unlink")
            case "resume":
                Button("Resume tasks") { showing = true }.accessibilityIdentifier("provider.resume")
            case "unhold":
                Button("Try again") { submit(draft) }.accessibilityIdentifier("task.unhold")
            case "reply":
                Button("Reply") { showing = true }.accessibilityIdentifier("question.submit")
            case "archive":
                Button("Archive this version") { showing = true }.accessibilityIdentifier("task.archive")
            case "scope":
                Button("Edit request") { showing = true }.accessibilityIdentifier("task.scope")
            case "finding":
                Button("Close finding") { showing = true }.accessibilityIdentifier("finding.close")
            case "plan":
                Button("Plan earlier version") { showing = true }.accessibilityIdentifier("task.requestPlan")
            default: EmptyView()
            }
        }
        .buttonStyle(.borderedProminent)
        .sheet(isPresented: $showing) {
            NavigationStack {
                Form {
                    Text(request.summary).fixedSize(horizontal: false, vertical: true)
                    if let choices = request.choices {
                        ForEach(choices, id: \.id) { choice in
                            Button {
                                draft.selection = choice.id
                            } label: {
                                HStack {
                                    Text(choice.label).fixedSize(horizontal: false, vertical: true)
                                    Spacer()
                                    if draft.selection == choice.id { Image(systemName: "checkmark") }
                                }
                                .contentShape(Rectangle())
                                .frame(minHeight: 44)
                            }
                            .accessibilityAddTraits(draft.selection == choice.id ? .isSelected : [])
                        }
                    } else if request.kind == "reply" {
                        field("Your answer", \.note)
                    } else if request.kind == "scope" {
                        field("Goal", \.goal)
                        field("Paths, one per line", \.paths)
                        field("Out of scope", \.exclusions)
                        if let requirements = request.requirements {
                            Section("Done when") {
                                ForEach(requirements.indices, id: \.self) { index in
                                    TextField("Requirement", text: Binding(
                                        get: { draft.requirements?[index] ?? "" },
                                        set: { draft.requirements?[index] = $0 }
                                    ), axis: .vertical)
                                }
                                if draft.requirements != request.requirements {
                                    Text("You’ll check edited requirements yourself.")
                                }
                            }
                        }
                    } else if request.kind == "finding" {
                        if let run = request.run, let head = request.head {
                            Text("Build #\(run) · \(head)").textSelection(.enabled)
                        }
                        field("Why can this close?", \.note)
                    } else if request.kind == "archive" {
                        Text("You can restore this version from Archive.")
                    }
                }
                .formStyle(.grouped)
                .navigationTitle(title)
                .toolbar {
                    ToolbarItem(placement: .cancellationAction) {
                        Button("Cancel") { showing = false }
                    }
                    ToolbarItem(placement: .confirmationAction) {
                        Button(title) {
                            showing = false
                            submit(draft)
                        }
                        .disabled(!valid)
                    }
                }
            }
            #if os(macOS)
            .frame(minWidth: 440, minHeight: 340)
            #endif
        }
    }

    private var title: String {
        switch request.kind {
        case "route": "Use builder"
        case "place": "Assign task"
        case "reply": "Send reply"
        case "unlink": "Stop waiting"
        case "resume": "Resume tasks"
        case "scope": "Save request"
        case "finding": "Close finding"
        case "archive": "Archive"
        default: "Request plan"
        }
    }

    private var valid: Bool {
        switch request.kind {
        case "scope":
            draft != TaskRecovery(request) && draft.goal?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty == false &&
                draft.requirements?.allSatisfy { !$0.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty } == true
        case "route", "place": request.choices?.contains(where: { $0.id == draft.selection }) == true
        case "reply", "finding": draft.note?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty == false
        default: true
        }
    }

    private func field(_ label: String, _ key: WritableKeyPath<TaskRecovery, String?>) -> some View {
        Section(label) {
            TextField(label, text: Binding(get: { draft[keyPath: key] ?? "" }, set: { draft[keyPath: key] = $0 }), axis: .vertical)
                .lineLimit(1...8)
        }
    }
}
