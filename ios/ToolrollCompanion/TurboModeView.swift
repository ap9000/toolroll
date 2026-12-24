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
                details.themedRowSurface()
            }
            .listStyle(.insetGrouped)
            .themedGroupedSurface()
            .navigationTitle(rails.line)
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .confirmationAction) { Button("Done") { dismiss() } }
            }
        }
        .themedSheetBackground()
        .presentationDetents([.medium, .large], selection: $height)
        .presentationDragIndicator(.visible)
    }

    @ViewBuilder
    private var details: some View {
        if rails.governed {
            let paused = rails.state == "paused"
            if let note = rails.note { Text(verbatim: note) }
            if paused { Text("Every step asks until you resume.") }
            Section {
                if rails.scopes.isEmpty {
                    Text("No routine steps selected.").foregroundStyle(.secondary)
                } else {
                    ForEach(rails.scopes) { scope in Text(verbatim: scope.label) }
                }
                if let error { Text(verbatim: error).foregroundStyle(ToolrollTheme.danger) }
                if rails.canPause || rails.canResume {
                    Button {
                        change(rails.canPause ? .pause : .resume)
                    } label: {
                        HStack {
                            Text(rails.canPause ? "Pause" : "Resume")
                            if saving { ProgressView().controlSize(.small) }
                        }
                        .frame(minHeight: 44)
                    }
                    .disabled(!enabled || saving)
                }
            } header: {
                Text(paused ? "Runs on its own when resumed" : "Runs on its own")
            } footer: {
                VStack(alignment: .leading, spacing: 4) {
                    Text("Always asks").bold()
                    Text(TurboWords.alwaysAsks)
                }
            }
            Section {
                NavigationLink {
                    TurboActivity(load: load)
                } label: {
                    LabeledContent("Activity") {
                        Text(TurboWords.automaticCount(rails.autoCount)).monospacedDigit()
                    }
                    .fixedSize(horizontal: false, vertical: true)
                }
                .accessibilityIdentifier("turbo.activity")
            }
            if let releases = rails.releases {
                Section {
                    LabeledContent("Automatic releases", value: releaseStatus(releases))
                        .fixedSize(horizontal: false, vertical: true)
                } footer: {
                    if let note = releases.note { Text(verbatim: note) }
                }
            }
        } else {
            Text(verbatim: rails.note ?? "Turbo mode covers Claude chats only for now.")
        }
    }

    private func releaseStatus(_ releases: TurboReleases) -> String {
        if releases.active { return "On" }
        guard releases.enabled else { return "Off" }
        return rails.state == "paused" ? "Paused" : "Inactive"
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
                            Text(verbatim: step.summary).fixedSize(horizontal: false, vertical: true)
                            Text(verbatim: detail(step)).monospacedDigit().font(.footnote).foregroundStyle(.secondary)
                        }
                        .accessibilityElement(children: .combine)
                    }
                    .themedRowSurface()
                } header: {
                    if days.count > 1 {
                        Text(day == .distantPast ? "Unknown date" : day.formatted(date: .abbreviated, time: .omitted))
                    }
                }
            }
            Group {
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
            .themedRowSurface()
        }
        .listStyle(.insetGrouped)
        .themedGroupedSurface()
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
    @State private var reasonHeight: CGFloat = 0

    var body: some View {
        let input = request.displayInput
        let step = input?.step ?? request.title
        let reason = input == nil && !request.hidden ? "Toolroll can’t show the full input. Only Don’t allow is available." : request.reason
        VStack(alignment: .leading, spacing: 8) {
            // At accessibility sizes the title and actions can be taller than the keyboard leaves free.
            let scrollAll = type.isAccessibilitySize
            if !scrollAll { title }
            // Only the command scrolls. Why it asks stays beside the buttons that answer it.
            let more = input?.more
            let canExpand = expanded || more != nil || fullHeight > previewHeight + 1
            if scrollAll {
                let limit = max(88, availableHeight * 0.62)
                ScrollViewReader { proxy in
                    ScrollView {
                        VStack(alignment: .leading, spacing: 8) {
                            title
                            command(step: step, more: more)
                            if canExpand {
                                Button(expanded ? "Show less" : "Show all") { expanded.toggle() }.font(.callout).frame(minHeight: 44)
                            }
                            why(reason)
                            actions(canAllow: input != nil)
                        }
                        .onGeometryChange(for: CGFloat.self, of: { $0.size.height }) { explanationHeight = $0 }
                    }
                    .scrollBounceBehavior(.basedOnSize)
                    .frame(height: min(limit, explanationHeight ?? limit))
                    .onChange(of: error) { _, message in
                        if message != nil { proxy.scrollTo("answerError", anchor: .top) }
                    }
                }
            } else {
                CommandScroll(limit: max(66, availableHeight * 0.4 - reasonHeight - (canExpand ? 52 : 8)),
                              toggle: canExpand ? (expanded ? "Show less" : "Show all", { expanded.toggle() }) : nil) {
                    command(step: step, more: more)
                }
                why(reason).onGeometryChange(for: CGFloat.self, of: { $0.size.height }) { reasonHeight = $0 }
                actions(canAllow: input != nil)
            }
        }
        .padding(12)
        .background(DesignTokens.surfaceQuestion, in: RoundedRectangle(cornerRadius: 12))
        .accessibilityElement(children: .contain)
        .onAppear {
            var announcement = AttributedString("Allow this step? \(step). \(reason)")
            announcement.accessibilitySpeechAnnouncementPriority = .low
            AccessibilityNotification.Announcement(announcement).post()
        }
    }

    private var title: some View {
        HStack {
            Text("Allow this step?").font(.headline).accessibilityAddTraits(.isHeader)
                .fixedSize(horizontal: false, vertical: true)
            Spacer(minLength: 4)
            if count > 1 { Text("1 of \(count)").font(.footnote).foregroundStyle(.primary.opacity(0.8)).monospacedDigit() }
            if saving { ProgressView().controlSize(.small).accessibilityLabel("Sending answer") }
        }
    }

    private func actions(canAllow: Bool) -> some View {
        let layout = type >= .xxLarge ? AnyLayout(VStackLayout(spacing: 8)) : AnyLayout(HStackLayout(spacing: 8))
        return layout {
            if canAllow {
                Button("Allow once") { answer(.answer(request, .allow)) }
                    .buttonStyle(ThemeButtonStyle(.primary, compact: false))
            }
            Button("Don't allow") { answer(.answer(request, .deny)) }
                .buttonStyle(ThemeButtonStyle(.secondary, compact: false, plain: canAllow))
        }
        .disabled(!enabled || saving)
    }

    private func why(_ reason: String) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            Text(verbatim: reason).font(.callout).foregroundStyle(.primary.opacity(0.8))
            if let error {
                HStack(alignment: .firstTextBaseline) {
                    StatusGlyph(.failed)
                    Text(verbatim: error).font(.callout).foregroundStyle(.primary)
                }
                .id("answerError")
            }
        }
        .fixedSize(horizontal: false, vertical: true)
    }

    private func command(step: String, more: String?) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            Text(verbatim: step)
                .lineLimit(expanded || type.isAccessibilitySize ? nil : 4)
                .fixedSize(horizontal: false, vertical: true)
                .frame(maxWidth: .infinity, alignment: .leading)
                .onGeometryChange(for: CGFloat.self, of: { $0.size.height }) { if !expanded { previewHeight = $0 } }
                .background {
                    Text(verbatim: step).fixedSize(horizontal: false, vertical: true).hidden()
                        .onGeometryChange(for: CGFloat.self, of: { $0.size.height }) { fullHeight = $0 }
                }
                .font(.body.monospaced())
                .textSelection(.enabled)
            if expanded, let more {
                Text(verbatim: more).font(.body.monospaced()).textSelection(.enabled)
                    .fixedSize(horizontal: false, vertical: true)
                    .frame(maxWidth: .infinity, alignment: .leading)
            }
        }
    }
}
