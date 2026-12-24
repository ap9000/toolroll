import SwiftUI
import ToolrollCore
import ToolrollSharedUI
import enum ToolrollShared.TurboWords
import struct ToolrollShared.DirectChatGuardrails
import struct ToolrollShared.TurboStep
import struct ToolrollShared.DirectChatStepsResponse

struct TurboPopover: View {
    let store: WorkbenchStore
    let threadID: String
    let rules: DirectChatGuardrails
    @Environment(\.toolrollSecondary) private var muted
    @Environment(\.toolrollButtonAccent) private var accent
    @Environment(\.dismiss) private var dismiss
    @State private var activity = false

    var body: some View {
        VStack(alignment: .leading, spacing: 16) {
            if !rules.governed {
                Text(verbatim: rules.note ?? "Turbo mode covers Claude chats only for now.")
            } else if activity {
                Button { activity = false } label: {
                    Label("Turbo mode", systemImage: "chevron.left")
                }
                .buttonStyle(.plain)
                TurboActivity { try await store.loadTurboSteps(threadID, before: $0) }
            } else {
                let canChange = rules.canPause || rules.canResume
                if let note = rules.note { Text(verbatim: note).foregroundStyle(muted) }
                if rules.canResume { Text("Every step asks until you resume.").font(.headline) }
                if canChange {
                    VStack(alignment: .leading, spacing: 4) {
                        Text(rules.canResume ? "Runs on its own when resumed" : "Runs on its own").font(.headline)
                        if rules.scopes.isEmpty { Text("No routine steps selected.").foregroundStyle(muted) }
                        ForEach(rules.scopes) { scope in Text(verbatim: scope.label) }
                        if let warning = rules.projectCodeWarning { Text(warning).foregroundStyle(muted) }
                    }
                }
                VStack(alignment: .leading, spacing: 4) {
                    Text("Always asks").font(.headline)
                    Text(TurboWords.alwaysAsks)
                        .foregroundStyle(muted)
                }
                Button { activity = true } label: {
                    HStack(spacing: 4) {
                        Text("Activity")
                        Spacer(minLength: 0)
                        Text(TurboWords.automaticCount(rules.autoCount)).monospacedDigit()
                        Image(systemName: "chevron.right").font(.caption).foregroundStyle(.secondary).accessibilityHidden(true)
                    }
                    .frame(minHeight: 28)
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                HStack {
                    let action: TurboAction = rules.canResume ? .resume : .pause
                    Button(action == .pause ? "Pause" : "Resume") {
                        Task { await store.changeTurbo(threadID, action: action) }
                    }
                    .buttonStyle(ThemeButtonStyle(.secondary, compact: false))
                    .disabled(!canChange || store.turboSending.contains(threadID))
                    .help(action == .pause ? "Pause Turbo mode for this project" : "Resume Turbo mode for this project")
                    if store.turboSending.contains(threadID) { ProgressView().controlSize(.small) }
                    Spacer()
                    if let chat = store.chatThreads.first(where: { $0.id == threadID }) {
                        Button {
                            dismiss()
                            store.openProjectSettings(projectName: chat.projectName)
                        } label: {
                            Text("Project settings…").frame(minHeight: 28).contentShape(Rectangle())
                        }
                        .buttonStyle(.plain)
                        .foregroundStyle(accent)
                    }
                }
            }
        }
        .padding(16)
        .frame(width: 300, alignment: .leading)
        .fixedSize(horizontal: false, vertical: true)
    }
}

struct TurboActivity: View {
    let page: (Int?) async throws -> DirectChatStepsResponse
    @State private var steps: [TurboStep] = []
    @State private var next: Int?
    @State private var loading = false
    @State private var problem: String?

    var body: some View {
        if !steps.isEmpty {
            let days = Dictionary(grouping: steps) { step in
                DirectChatDateParser.parse(step.at).map { Calendar.current.startOfDay(for: $0) } ?? .distantPast
            }
            List {
                ForEach(days.keys.sorted(by: >), id: \.self) { day in
                    Section {
                        ForEach(days[day] ?? []) { step in
                            VStack(alignment: .leading, spacing: 2) {
                                Text(verbatim: step.summary).lineLimit(1).truncationMode(.middle)
                                Text(verbatim: detail(step)).monospacedDigit().font(.footnote).foregroundStyle(.secondary)
                            }
                            .listRowSeparator(.hidden)
                        }
                    } header: {
                        if days.count > 1 && day != .distantPast { Text(day, style: .date) }
                    }
                    .listSectionSeparator(.hidden)
                }
            }
            .listStyle(.plain)
            .scrollContentBackground(.hidden)
            .frame(height: 280)
        }
        VStack(alignment: .leading, spacing: 8) {
            if loading {
                ProgressView("Loading steps…").controlSize(.small)
            } else if let problem {
                Text(verbatim: problem)
                Button("Try again") { Task { await load() } }
            } else if next != nil {
                Button("Show more") { Task { await load() } }
            } else if steps.isEmpty {
                Text("Nothing yet.").foregroundStyle(.secondary)
            }
        }
        .task { await load() }
    }

    private func load() async {
        guard !loading else { return }
        loading = true
        problem = nil
        defer { loading = false }
        do {
            let page = try await page(next)
            guard !Task.isCancelled else { return }
            steps += page.steps
            next = page.next
        } catch ToolrollClientError.decoding {
            problem = "Toolroll couldn’t read the steps."
        } catch {
            problem = error.localizedDescription
        }
    }

    private func detail(_ step: TurboStep) -> String {
        let label = switch step.outcome {
        case "auto": step.scopeLabel ?? "Automatic"
        case "allowed": step.by.map { "Allowed by " + $0 } ?? "Allowed"
        case "denied": "Not allowed"
        case "expired": "Expired"
        case "withdrawn": "Withdrawn"
        case "pending": "Needs you"
        default: "Unknown"
        }
        guard let date = DirectChatDateParser.parse(step.at) else { return label }
        let calendar = Calendar.current
        return label + String(format: " · %02d:%02d", calendar.component(.hour, from: date), calendar.component(.minute, from: date))
    }
}
