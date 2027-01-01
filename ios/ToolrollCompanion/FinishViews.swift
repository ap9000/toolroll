import SwiftUI
import ToolrollCompanionCore
import ToolrollSharedUI

/// How a confirmed finishing act ended, for the sheet that asked.
enum FinishOutcome: Equatable {
    case done
    /// The person cancelled the passkey sheet: nothing to say.
    case cancelled
    case failed(ApprovalFailure)
}

/// A finishing act the person tapped, for `.sheet(item:)`.
struct FinishSheetItem: Identifiable {
    let request: FinishRequest
    var id: String { "\(request)" }
}

// MARK: - Dock

struct FinishDock: View {
    let offer: FinishOffer
    let enabled: Bool
    let onAct: (FinishRequest) -> Void

    var body: some View {
        switch offer {
        case .act(let label, let request, let title, let detail):
            VStack(spacing: 10) {
                header(title, detail)
                Button { onAct(request) } label: {
                    Label(label, systemImage: "faceid")
                }
                .buttonStyle(ThemeButtonStyle(Self.isUndo(request) ? .stop : .primary))
                .disabled(!enabled)
            }
        case .status(let title, let detail):
            header(title, detail)
        case .update:
            EmptyView() // FinishUpdateDock draws it
        case .pullRequest(let title, let detail, let url):
            VStack(alignment: .leading, spacing: DesignTokens.spaceSm) {
                header(title, detail)
                if let url { Link("View pull request", destination: url).frame(minHeight: DesignTokens.targetTouch) }
            }
        }
    }

    static func isUndo(_ request: FinishRequest) -> Bool {
        if case .land(_, true) = request { return true }
        return false
    }

    private func header(_ title: String, _ detail: String?) -> some View {
        VStack(alignment: .leading, spacing: 2) {
            if !title.isEmpty {
                Text(title)
                    .font(.subheadline.weight(.semibold))
                    .foregroundStyle(ToolrollTheme.ink)
                    .fixedSize(horizontal: false, vertical: true)
            }
            if let detail, !detail.isEmpty {
                Text(detail)
                    .font(.footnote)
                    .foregroundStyle(ToolrollTheme.muted)
                    .fixedSize(horizontal: false, vertical: true)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .accessibilityElement(children: .combine)
    }
}

// MARK: - Confirmation sheet

/// If the reviewed terms change, show them again before asking for confirmation.
struct FinishSheet: View {
    let appState: CompanionAppState
    @State var request: FinishRequest
    @State private var alternative: FinishRequest?

    var workflow: AnyView?

    private enum Phase: Equatable {
        case loading
        case ready(PreparedFinish)
        /// What was on screen no longer holds (the Mac said so, or the review timed out). Nothing was done.
        case changed(String)
        /// The Mac refused (or couldn't be read): its reason, in plain words.
        case failed(String)
    }

    @State private var phase: Phase = .loading
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        Group {
            if workflow != nil {
                review
            } else {
                NavigationStack {
                    review
                        .phoneTitle(navigationTitle)
                        .navigationBarTitleDisplayMode(.inline)
                        .toolbar {
                            ToolbarItem(placement: .cancellationAction) {
                                Button("Cancel") { dismiss() }.disabled(appState.actionInFlight)
                            }
                        }
                }
            }
        }
        .overlay(alignment: .top) { SigningBanner(wording: appState.signingWording) }
        .themedSheetBackground()
        .presentationDetents([.large])
        .interactiveDismissDisabled(appState.actionInFlight)
        .task { await prepare() }
    }

    private var review: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 14) {
                workflow
                switch phase {
                case .loading:
                    HStack { Spacer(); ProgressView(); Spacer() }.padding(.vertical, 40)
                case .ready(let prepared):
                    terms(prepared.terms)
                case .changed(let message):
                    noticeCard(title: "This changed — review again", text: message)
                case .failed(let message):
                    noticeCard(title: failedTitle, text: message, danger: true)
                }
            }
            .padding(.horizontal, 20)
            .padding(.top, 8)
            .padding(.bottom, 16)
        }
        .background(ToolrollTheme.paper.ignoresSafeArea())
        .safeAreaInset(edge: .bottom) { actions }
    }

    // MARK: Terms

    @ViewBuilder
    private func terms(_ terms: FinishTerms) -> some View {
        if let options = terms.recovery, options.count > 1 {
            Menu("Other recovery options") {
                ForEach(["complete", "rollback", "dismiss"], id: \.self) { choice in
                    if choice != terms.kind, let key = options[choice] {
                        Button(choice == "complete" ? "Finish landing" : choice == "rollback" ? "Restore branch" : "Clear notice") {
                            Task { await prepare(recoveryKey: key) }
                        }
                    }
                }
            }
            .frame(minHeight: DesignTokens.targetTouch).disabled(appState.actionInFlight)
        }
        VStack(spacing: 0) {
            ForEach(Array(facts(terms).enumerated()), id: \.offset) { index, fact in
                if index > 0 { Divider().overlay(ToolrollTheme.hairline) }
                row(fact)
            }
        }
        .card()
        if case .ready(let prepared) = phase, let binding = prepared.challenge.binding {
            if let key = binding.planKey { row(Fact(label: "Plan", value: key, mono: true)) }
            if let receipt = binding.receiptDigest { row(Fact(label: "Result", value: receipt, mono: true)) }
        }
        if !terms.lines.isEmpty {
            VStack(alignment: .leading, spacing: 6) {
                ForEach(Array(terms.lines.enumerated()), id: \.offset) { _, line in
                    Text(line)
                        .font(.footnote)
                        .foregroundStyle(ToolrollTheme.body)
                        .fixedSize(horizontal: false, vertical: true)
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            .accessibilityElement(children: .combine)
        }
    }

    private struct Fact {
        let label: String
        let value: String
        var mono = false
        var link: URL?
        var emphasis = false
    }

    /// The facts the person decides on: where it goes, the exact commit or head, checks, the pull request, the method and
    /// any override, and whether it can be undone.
    private func facts(_ terms: FinishTerms) -> [Fact] {
        let short = { (sha: String?) in sha.map { String($0.prefix(7)) } }
        switch terms.kind {
        case "complete", "rollback", "dismiss":
            return [Fact(label: "Branch", value: terms.branch ?? "—"), Fact(label: "Reviewed", value: terms.commit ?? "—", mono: true),
                    Fact(label: "Previous", value: terms.onto ?? "—", mono: true)]
        case "land":
            var facts = [Fact(label: "Lands on", value: terms.branch ?? "—")]
            if let commit = short(terms.commit) { facts.append(Fact(label: "Commit", value: commit, mono: true)) }
            if let onto = short(terms.onto) { facts.append(Fact(label: "On top of", value: onto, mono: true)) }
            facts.append(Fact(label: "Checks", value: terms.checks == "passed" ? "Passed on these exact files" : "No check command"))
            return facts
        case "undo":
            var facts = [Fact(label: "Branch", value: terms.branch ?? "—")]
            if let commit = short(terms.commit) { facts.append(Fact(label: "Reverts", value: commit, mono: true)) }
            facts.append(Fact(label: "How", value: "A new commit; nothing is rewritten"))
            return facts
        case "merge":
            var facts: [Fact] = []
            if let pr = terms.pr {
                facts.append(Fact(label: "Pull request", value: "#\(pr)", mono: true, link: terms.url.flatMap(Self.safeURL)))
            }
            // The repository and the base GitHub reports for the pull request now (what the passkey signs).
            if let repo = terms.githubRepo { facts.append(Fact(label: "Repository", value: repo)) }
            facts.append(Fact(label: "Into", value: terms.base ?? "The base branch"))
            if let head = terms.head { facts.append(Fact(label: "Head", value: head, mono: true)) }
            facts.append(Fact(label: "Method", value: Self.methodWords(terms.method)))
            if let checks = terms.checks { facts.append(Fact(label: "Checks", value: checks)) }
            if let anyway = terms.anyway { facts.append(Fact(label: "Full check", value: "Not waiting for it. \(anyway)", emphasis: true)) }
            return facts
        default:
            return [Fact(label: "Opens on", value: terms.target ?? "Your project's GitHub repository")]
        }
    }

    private func row(_ fact: Fact) -> some View {
        HStack(alignment: .firstTextBaseline, spacing: 12) {
            Text(fact.label)
                .font(.subheadline)
                .foregroundStyle(ToolrollTheme.muted)
                .frame(width: 104, alignment: .leading)
            Group {
                if let link = fact.link {
                    Link(destination: link) {
                        Text(fact.value).font(.subheadline.monospaced().weight(.medium)).underline()
                    }
                } else {
                    Text(fact.value)
                        .font(fact.mono ? .subheadline.monospaced().weight(.medium) : .subheadline.weight(fact.emphasis ? .semibold : .regular))
                }
            }
            .foregroundStyle(ToolrollTheme.ink)
            .frame(maxWidth: .infinity, alignment: .leading)
            .fixedSize(horizontal: false, vertical: true)
        }
        .padding(.horizontal, 16)
        .padding(.vertical, 12)
        .accessibilityElement(children: .combine)
    }

    private static func methodWords(_ method: String?) -> String {
        switch method {
        case "squash": return "Squash and merge"
        case "rebase": return "Rebase and merge"
        case "merge": return "Merge commit"
        default: return method ?? "The project's method"
        }
    }

    /// Only an https GitHub link opens (the Mac's record; display only).
    private static func safeURL(_ raw: String) -> URL? {
        guard let url = URL(string: raw), url.scheme == "https", url.host == "github.com" else { return nil }
        return url
    }

    // MARK: Notices

    private func noticeCard(title: String, text: String, danger: Bool = false) -> some View {
        HStack(alignment: .top, spacing: 10) {
            Image(systemName: "exclamationmark.circle")
                .foregroundStyle(danger ? ToolrollTheme.danger : ToolrollTheme.ink)
                .accessibilityHidden(true)
            VStack(alignment: .leading, spacing: 4) {
                Text(title).font(.subheadline.weight(.semibold)).foregroundStyle(ToolrollTheme.ink)
                Text(text)
                    .font(.footnote)
                    .foregroundStyle(ToolrollTheme.muted)
                    .fixedSize(horizontal: false, vertical: true)
            }
            Spacer(minLength: 0)
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 12)
        .background(ToolrollTheme.surface, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
        .overlay(RoundedRectangle(cornerRadius: 12, style: .continuous).strokeBorder(ToolrollTheme.controlLine, lineWidth: 1))
        .accessibilityElement(children: .combine)
    }

    // MARK: Actions

    @ViewBuilder
    private var actions: some View {
        VStack(spacing: 8) {
            switch phase {
            case .loading:
                EmptyView()
            case .ready(let prepared):
                Button { Task { await confirm(prepared) } } label: {
                    Text(prepared.challenge.binding?.anyway == true ? "Merge anyway" : navigationTitle)
                }
                .accessibilityIdentifier("finish.confirm")
                .buttonStyle(ThemeButtonStyle(FinishDock.isUndo(request) ? .stop : .primary, busy: appState.actionInFlight))
                .disabled(appState.actionInFlight || !appState.canRunActions)
                if !appState.isLoginOnlyPasskeys && (prepared.challenge.sessionEligible != true || appState.alwaysAsk || appState.passkeyStatus?.windowMinutes == 0) {
                    Text("Passkey required").font(.caption).foregroundStyle(.secondary)
                }
            case .changed:
                Button("Review again") { Task { await prepare() } }
                    .buttonStyle(SignalButtonStyle())
            case .failed:
                CardActionRow {
                    Button("Try again") { Task { await prepare() } }
                    if let alternative {
                        Button("Open pull request") { request = alternative; Task { await prepare() } }
                    }
                }
            }
        }
        .padding(.horizontal, 20)
        .padding(.vertical, 12)
        .background(ToolrollTheme.paper)
    }

    private var navigationTitle: String {
        if case .ready(let prepared) = phase { return prepared.terms.title }
        switch request {
        case .openPullRequest: return "Open pull request"
        case .land(_, let undo): return undo ? "Undo landing" : "Land"
        case .ship: return "Merge pull request"
        }
    }

    private var failedTitle: String {
        switch request {
        case .openPullRequest: return "Can't open a pull request from here"
        case .land(_, let undo): return undo ? "Can't undo from here" : "Can't land from here"
        case .ship: return "Can't merge from here"
        }
    }

    private func prepare(recoveryKey: String? = nil) async {
        phase = .loading
        alternative = nil
        do {
            let prepared = try await appState.prepareFinish(request, recoveryKey: recoveryKey)
            guard prepared.terms.handoff != true else {
                throw ApprovalLocalRefusal("Update Toolroll to land in a checked-out folder.")
            }
            phase = .ready(prepared)
        } catch {
            if case .land(let task, false) = request {
                let scope = appState.chatScope
                await appState.loadSteps(task, quiet: true)
                guard scope == appState.chatScope else { dismiss(); return }
                let cards = appState.steps(task).value
                if case .act(_, let next, _, _)? = FinishOffer.from(cards?.finish, task: task, review: cards?.review),
                   case .openPullRequest = next { alternative = next }
            }
            phase = .failed(ApprovalCopy.failure(error, verb: request.verb)?.message ?? "Your Mac couldn't read this just now. Try again.")
        }
    }

    private func confirm(_ prepared: PreparedFinish) async {
        // A review older than its challenge is looked at again, never signed as is.
        if prepared.isExpired(now: Date()) {
            phase = .changed("It's been a while, so look at it once more before you confirm.")
            return
        }
        switch await appState.confirmFinish(prepared) {
        case .done:
            dismiss()
        case .cancelled:
            break
        case .failed(let failure):
            switch failure.kind {
            case .changed: phase = .changed(failure.message)
            case .outcomeUnknown, .failed: phase = .failed(failure.message)
            }
        }
    }
}

/// Accepted work whose branch moved on: one tap rebuilds and checks it with the newest changes.
struct FinishUpdateDock: View {
    let behind: BehindMain
    let enabled: Bool
    let problem: String?
    let onUpdate: () async -> Void
    @State private var sending = false

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            Text("\(behind.main) has \(behind.behind == 1 ? "1 newer change" : "\(behind.behind) newer changes")")
                .font(.subheadline.weight(.semibold)).foregroundStyle(ToolrollTheme.ink)
            Text(problem ?? "Update to bring them in and check both together. Then you can land it.")
                .font(.footnote).foregroundStyle(problem == nil ? ToolrollTheme.muted : ToolrollTheme.danger)
                .fixedSize(horizontal: false, vertical: true)
            Button {
                guard !sending else { return }
                sending = true
                Task { await onUpdate(); sending = false }
            } label: {
                Text(sending ? "Updating…" : "Update and check again").frame(maxWidth: .infinity)
            }
            .buttonStyle(ThemeButtonStyle(.primary))
            .disabled(!enabled || sending)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }
}

extension Optional where Wrapped == FinishOffer {
    /// The offer is an act (a button), not only where it stands.
    var isAct: Bool {
        if case .act? = self { return true }
        if case .update? = self { return true }
        return false
    }
}

extension FinishOffer {
    var isAct: Bool { Optional(self).isAct }
}
