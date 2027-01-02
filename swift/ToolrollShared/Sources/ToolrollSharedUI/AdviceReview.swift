import SwiftUI
import ToolrollShared

public struct AdviceReview: View {
    private let load: @MainActor () async throws -> [AdviceRequest]
    private let decide: @MainActor (String, Bool) async throws -> Void
    @State private var requests: [AdviceRequest] = []
    @State private var position = 0
    private var request: AdviceRequest? { requests.indices.contains(position) ? requests[position] : nil }
    @State private var busy = true
    @State private var problem: String?
    @State private var outcome: String?
    @Environment(\.dismiss) private var dismiss

    public init(load: @escaping @MainActor () async throws -> AdviceInbox,
                decide: @escaping @MainActor (String, Bool) async throws -> Void) {
        self.load = { try await load().result }
        self.decide = decide
    }

    public init(requests: @escaping @MainActor () async throws -> [AdviceRequest],
                decide: @escaping @MainActor (String, Bool) async throws -> Void) {
        self.load = requests
        self.decide = decide
    }

    public var body: some View {
        NavigationStack {
            Form {
                if let outcome { Text(outcome) }
                if let problem {
                    Text(problem)
                    Button("Reload requests") { Task { await refresh() } }.disabled(busy)
                } else if let row = request {
                    if requests.count > 1 {
                        HStack {
                            Button { position -= 1; outcome = nil } label: {
                                Image(systemName: "chevron.left").frame(minWidth: 44, minHeight: 44)
                            }.accessibilityLabel("Previous request").disabled(position == 0)
                            Spacer()
                            Text("\(position + 1) of \(requests.count)").monospacedDigit()
                            Spacer()
                            Button { position += 1; outcome = nil } label: {
                                Image(systemName: "chevron.right").frame(minWidth: 44, minHeight: 44)
                            }.accessibilityLabel("Next request").disabled(position + 1 >= requests.count)
                        }.buttonStyle(.borderless).disabled(busy)
                    }
                    Section("Ask \(row.destination.name) to \(row.purpose)?") {
                        if let room = row.destination.roomTitle { Text(verbatim: room) }
                        Text(verbatim: row.audienceNote)
                        Text(verbatim: row.brief.objective)
                        Text(verbatim: row.projectIds.joined(separator: "\n"))
                    }
                    Section {
                        DisclosureGroup("Review shared details") {
                            Text("From \(row.source.roomTitle ?? row.source.name) · \(row.requestedBy)")
                            if let task = row.taskId { Text("Task · \(task)") }
                            if let run = row.runId { Text("Run · \(run)") }
                            if let result = row.resultId { Text("Result · \(result)") }
                            if let digest = row.candidateDigest { Text("Version · \(digest)") }
                            if !row.brief.currentState.isEmpty { Text(verbatim: row.brief.currentState) }
                            lines("Required", row.brief.acceptance)
                            lines("Limit", row.brief.constraints)
                            lines("Reference", row.brief.refs)
                        }
                    }
                    Section {
                        Button("Send request") { submit(row, true) }.accessibilityIdentifier("advice.send")
                        Button("Decline", role: .destructive) { submit(row, false) }
                    }.disabled(busy)
                } else if !busy && outcome == nil { Text("No requests to review.") }
                if busy { ProgressView() }
            }
            .id(request?.id)
            .formStyle(.grouped)
            .navigationTitle("Advice requests")
            .toolbar { ToolbarItem(placement: .cancellationAction) { Button("Done") { dismiss() } } }
        }
        .task { await refresh() }
    }

    private func lines(_ label: String, _ values: [String]) -> some View {
        ForEach(values.indices, id: \.self) { i in Text("\(label) · \(values[i])") }
    }

    private func refresh() async {
        busy = true
        problem = nil
        do {
            requests = try await load()
            position = min(position, max(0, requests.count - 1))
        }
        catch { problem = "Couldn’t load requests. Check your connection and sign-in." }
        busy = false
    }

    private func submit(_ row: AdviceRequest, _ send: Bool) {
        guard !busy, request?.id == row.id else { return }
        busy = true
        outcome = nil
        Task {
            do {
                try await decide(row.id, send)
                outcome = send ? "Request sent." : "Request declined."
                requests = []
                await refresh()
            } catch {
                problem = "Couldn’t confirm the change. Reload to check the request."
                busy = false
            }
        }
    }
}
