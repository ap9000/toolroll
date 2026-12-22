import SwiftUI
import ToolrollCompanionCore
import ToolrollSharedUI

struct TurboModeSheet: View {
    let rails: DirectChatGuardrails
    let enabled: Bool
    let saving: Bool
    let error: String?
    let change: (TurboAction) -> Void
    let load: (Int?) async throws -> DirectChatStepsResponse
    @Environment(\.dismiss) private var dismiss
    @State private var height: PresentationDetent = .large

    var body: some View {
        NavigationStack {
            List {
                details.listRowSeparator(.hidden)
            }
            .listStyle(.plain)
            .navigationTitle(rails.governed ? "Turbo mode" : "")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .confirmationAction) { Button("Done") { dismiss() } }
            }
        }
        .presentationDetents([.medium, .large], selection: $height)
        .presentationDragIndicator(.visible)
    }

    @ViewBuilder
    private var details: some View {
        if rails.governed {
            if rails.state != "paused" {
                Text("Routine steps run on their own. Risky ones ask you first.")
                    .foregroundStyle(.secondary)
            }
            if let note = rails.note { Text(note).foregroundStyle(.secondary) }
            if rails.state != "paused", !rails.scopes.isEmpty {
                VStack(alignment: .leading, spacing: 8) {
                    Text("Runs on its own").font(.headline)
                    ForEach(rails.scopes) { scope in Text(scope.label) }
                }
            }
            VStack(alignment: .leading, spacing: 8) {
                Text("Always asks").font(.headline)
                Text(rails.state == "paused" ? "Every step asks until you resume." :
                    "Deleting work, sending anything off this computer, installs, secrets, and files outside this chat.")
                    .foregroundStyle(.secondary)
            }
            NavigationLink {
                TurboActivity(load: load)
            } label: {
                LabeledContent("Steps approved automatically") {
                    Text(rails.autoCount < 1000 ? "\(rails.autoCount)" : "1,000+").monospacedDigit()
                }
            }
            .accessibilityIdentifier("turbo.activity")
            if let error { Text(error).font(.footnote).foregroundStyle(ToolrollTheme.danger) }
            if rails.canPause || rails.canResume {
                Button {
                    change(rails.canPause ? .pause : .resume)
                } label: {
                    HStack {
                        if saving { ProgressView().controlSize(.small) }
                        Text(rails.canPause ? "Pause" : "Resume")
                    }
                    .frame(maxWidth: .infinity)
                }
                .controlSize(.large)
                .buttonStyle(.bordered)
                .buttonBorderShape(.capsule)
                .disabled(!enabled || saving)
            }
        } else if let note = rails.note {
            Text(note).foregroundStyle(.secondary)
        }
    }
}

private struct TurboActivity: View {
    let load: (Int?) async throws -> DirectChatStepsResponse
    @State private var steps: [TurboStep] = []
    @State private var next: Int?
    @State private var fetching = true
    @State private var error: String?
    @State private var page = 0

    var body: some View {
        List {
            let days = Dictionary(grouping: steps) { step in
                RelativeTime.date(step.at).map { Calendar.current.startOfDay(for: $0) } ?? Date.distantPast
            }
            ForEach(days.keys.sorted(by: >), id: \.self) { day in
                Section {
                    ForEach(days[day] ?? []) { step in
                        VStack(alignment: .leading, spacing: 4) {
                            Text(verbatim: step.summary).lineLimit(1).truncationMode(.middle)
                            Text(verbatim: detail(step)).font(.footnote).foregroundStyle(.secondary)
                        }
                        .accessibilityElement(children: .combine)
                    }
                } header: {
                    if days.count > 1 {
                        Text(day == .distantPast ? "Unknown date" : day.formatted(date: .abbreviated, time: .omitted))
                    }
                }
            }
            if fetching {
                ProgressView().frame(maxWidth: .infinity).accessibilityLabel("Loading activity")
            } else if let error {
                Text(error).foregroundStyle(ToolrollTheme.danger)
                Button("Try again") { fetchPage() }
            } else if next != nil {
                Button("Show more") { fetchPage() }
            } else if steps.isEmpty {
                Text("Nothing yet.").foregroundStyle(.secondary)
            }
        }
        .listStyle(.plain)
        .navigationTitle("Activity")
        .navigationBarTitleDisplayMode(.inline)
        .task(id: page) {
            guard fetching else { return }
            do {
                let response = try await load(next)
                try Task.checkCancellation()
                steps += response.steps
                next = response.next
            } catch {
                guard !Task.isCancelled else { return }
                self.error = (error as? CompanionRPCError)?.message ?? loadFailureMessage(error)
            }
            fetching = false
        }
    }

    private func fetchPage() {
        error = nil
        fetching = true
        page += 1
    }

    private func detail(_ step: TurboStep) -> String {
        let outcome: String = switch step.outcome {
        case "auto": step.scopeLabel ?? "Automatic"
        case "allowed": step.by.map { "Allowed by \($0)" } ?? "Allowed"
        case "denied": "Not allowed"
        case "pending": "Needs you"
        case "expired": "Expired"
        case "withdrawn": "Withdrawn"
        default: "Unknown"
        }
        guard let at = RelativeTime.date(step.at) else { return outcome }
        let calendar = Calendar.current
        let time = String(format: "%02d:%02d", calendar.component(.hour, from: at), calendar.component(.minute, from: at))
        return outcome + " · " + time
    }
}

struct TurboStepCard: View {
    let request: TurboRequest
    let count: Int
    let availableHeight: CGFloat
    let enabled: Bool
    let saving: Bool
    let error: String?
    let answer: (TurboAction) -> Void
    @Environment(\.dynamicTypeSize) private var type
    @State private var expanded = false
    @State private var explanationHeight: CGFloat?
    @State private var fullHeight: CGFloat = 0
    @State private var previewHeight: CGFloat = 0

    var body: some View {
        let input = request.displayInput
        VStack(alignment: .leading, spacing: 8) {
            HStack {
                Text("Allow this step?").font(.headline).accessibilityAddTraits(.isHeader)
                Spacer(minLength: 4)
                if saving { ProgressView().controlSize(.small).accessibilityLabel("Sending answer") }
                if count > 1 { Text("1 of \(count)").font(.footnote).foregroundStyle(.secondary).monospacedDigit() }
            }
            let limit = max(60, availableHeight * 0.4)
            ScrollView {
                explanation(input)
                    .onGeometryChange(for: CGFloat.self, of: { $0.size.height }) { explanationHeight = $0 }
            }
            .scrollBounceBehavior(.basedOnSize)
            .frame(height: min(limit, explanationHeight ?? limit))
            .id(error)
            let layout = type.isAccessibilitySize ? AnyLayout(VStackLayout(spacing: 8)) : AnyLayout(HStackLayout(spacing: 8))
            layout {
                if input != nil {
                    Button { answer(.answer(request, .allow)) } label: { label("Allow once") }
                        .buttonStyle(.borderedProminent)
                }
                Button { answer(.answer(request, .deny)) } label: { label("Don't allow") }
                    .buttonStyle(.bordered)
            }
            .buttonBorderShape(.capsule)
            .controlSize(.large)
            .frame(minHeight: 50)
            .disabled(!enabled || saving)
        }
        .padding(12)
        .background(DesignTokens.surfaceQuestion, in: RoundedRectangle(cornerRadius: DesignTokens.radiusMd))
        .onAppear {
            var announcement = AttributedString("Allow this step? \(request.title). \(request.reason)")
            announcement.accessibilitySpeechAnnouncementPriority = .low
            AccessibilityNotification.Announcement(announcement).post()
        }
    }

    private func label(_ text: String) -> some View {
        Text(text).font(.body.weight(.medium)).lineLimit(1).minimumScaleFactor(0.85)
            .frame(maxWidth: .infinity, minHeight: 26)
    }

    private func explanation(_ input: (step: String, more: String?)?) -> some View {
        let step = input?.step ?? request.title
        let reason = input == nil && !request.hidden ? "Toolroll can’t show the full input. Only Don’t allow is available." : request.reason
        return VStack(alignment: .leading, spacing: 8) {
            if let error { Text(verbatim: error).font(.footnote).foregroundStyle(ToolrollTheme.danger) }
            Text(verbatim: step)
                .lineLimit(expanded ? nil : 4)
                .fixedSize(horizontal: false, vertical: true)
                .frame(maxWidth: .infinity, alignment: .leading)
                .onGeometryChange(for: CGFloat.self, of: { $0.size.height }) { previewHeight = $0 }
                .background {
                    Text(verbatim: step).fixedSize(horizontal: false, vertical: true).hidden()
                        .onGeometryChange(for: CGFloat.self, of: { $0.size.height }) { fullHeight = $0 }
                }
                .font(DesignTokens.typeMono)
                .textSelection(.enabled)
            if expanded, let extra = input?.more {
                Text(verbatim: extra).font(DesignTokens.typeMono).textSelection(.enabled)
            }
            if expanded || input?.more != nil || fullHeight > previewHeight {
                Button(expanded ? "Show less" : "Show all") { expanded.toggle() }
                    .font(.callout).frame(minHeight: 44)
            }
            Text(verbatim: reason).font(.footnote).foregroundStyle(.secondary)
        }
    }
}
