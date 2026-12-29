import SwiftUI
import ToolrollCore
import ToolrollSharedUI

public struct AgentRequestsBannerView: View {
    @Bindable var store: WorkbenchStore

    public init(store: WorkbenchStore) {
        self.store = store
    }

    static func visibleAddedHosts(for request: AgentRequest, terms: AgentNetworkRequestTerms?) -> [String] {
        guard request.kind == .network else { return [] }
        return terms?.change.add ?? request.params.hosts ?? []
    }

    static func loopbackWarning(for request: AgentRequest, terms: AgentNetworkRequestTerms?) -> String? {
        guard request.kind == .network else { return nil }
        if terms?.after.loopback == "any" || terms?.change.local == "any" {
            return "Local services on this Mac will also be reachable."
        }
        return nil
    }

    static func openNetworkWarning(for request: AgentRequest, terms: AgentNetworkRequestTerms?) -> String? {
        guard request.kind == .network else { return nil }
        if terms?.after.mode == "open" || terms?.change.mode == "open" {
            return "Allows future builds to reach any host."
        }
        return nil
    }

    public var body: some View {
        if !store.pendingAgentRequests.isEmpty {
            VStack(spacing: 8) {
                ForEach(store.pendingAgentRequests) { request in
                    AgentRequestRowCard(store: store, request: request)
                        .id(store.accountMark)
                }
            }
            .padding(.horizontal, 10)
            .padding(.top, 4)
            .padding(.bottom, 6)
        }
    }
}

private struct AgentRequestRowCard: View {
    @Bindable var store: WorkbenchStore
    let request: AgentRequest

    @State private var errorMessage: String? = nil
    @State private var terms: AgentNetworkRequestTerms? = nil
    @State private var termsRead: Bool = false
    @State private var showDetails: Bool = false
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    private struct Approval {
        let request: AgentRequest
        let terms: AgentNetworkRequestTerms?
    }

    @State private var submitting = false
    @State private var stepUpPrompt: PasswordRequest<Approval>?

    private var canApprove: Bool {
        request.kind == .network ? terms != nil : request.appliedWords != nil
    }

    private var isBusy: Bool {
        submitting || store.resolvingAgentRequestId == request.id
    }

    private var addedHosts: [String] {
        AgentRequestsBannerView.visibleAddedHosts(for: request, terms: terms)
    }

    private var loopbackWarning: String? {
        AgentRequestsBannerView.loopbackWarning(for: request, terms: terms)
    }

    private var openNetworkWarning: String? {
        AgentRequestsBannerView.openNetworkWarning(for: request, terms: terms)
    }

    private var plainTitle: String {
        switch request.kind {
        case .network:
            let added = addedHosts
            if added.count == 1, let host = added.first {
                return "Allow \(host) for \(request.projectName)?"
            }
            if added.count > 1 {
                return "Allow \(added.count) hosts for \(request.projectName)?"
            }
            return "Allow network access for \(request.projectName)?"
        case .worktreeSetup:
            let cmd = (request.params.command ?? "").lowercased()
            if cmd.contains("install") || cmd.contains("pnpm") || cmd.contains("npm") || cmd.contains("yarn") || cmd.contains("bun") || cmd.contains("pip") {
                return "Install packages before builds start?"
            }
            return "Run setup before builds start for \(request.projectName)?"
        case .liveView:
            let show = request.params.showCommands ?? true
            return show ? "Show live commands for \(request.projectName)?" : "Hide live commands for \(request.projectName)?"
        }
    }

    private var plainSummary: String {
        let trimmedWhy = request.why.trimmingCharacters(in: .whitespacesAndNewlines)
        switch request.kind {
        case .network:
            if let terms {
                let scopeNote = terms.after.loopback == "any"
                    ? "Applies to future builds in \(request.projectName)."
                    : "Applies to future builds in \(request.projectName). Local services stay blocked."
                return trimmedWhy.isEmpty ? scopeNote : "\(trimmedWhy) \(scopeNote)"
            }
            return termsRead ? "Update Toolroll to review this request." : "Checking request details…"
        case .worktreeSetup:
            let base = trimmedWhy.isEmpty
                ? "Builds run offline, so packages need to install beforehand."
                : trimmedWhy
            return base
        case .liveView:
            return trimmedWhy.isEmpty
                ? "Changes whether command lines appear in the live activity feed."
                : trimmedWhy
        }
    }

    private var approveButtonLabel: String {
        switch request.kind {
        case .network:
            return "Allow"
        case .worktreeSetup:
            return "Approve setup"
        case .liveView:
            return "Allow"
        }
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack(alignment: .top, spacing: 10) {
                StatusGlyph(tone: .needs, size: 15)
                    .padding(.top, 2)

                VStack(alignment: .leading, spacing: 6) {
                    Text(plainTitle)
                        .font(.system(size: 13, weight: .semibold))
                        .foregroundStyle(ToolrollPalette.ink)
                        .fixedSize(horizontal: false, vertical: true)

                    Text(plainSummary)
                        .font(.system(size: 12))
                        .foregroundStyle(ToolrollPalette.muted)
                        .fixedSize(horizontal: false, vertical: true)

                    if request.kind == .network && addedHosts.count > 1 {
                        VStack(alignment: .leading, spacing: 3) {
                            ForEach(addedHosts, id: \.self) { host in
                                Text(verbatim: host)
                                    .font(.system(size: 11.5, design: .monospaced))
                                    .foregroundStyle(ToolrollPalette.ink)
                                    .textSelection(.enabled)
                                    .fixedSize(horizontal: false, vertical: true)
                            }
                        }
                        .padding(.horizontal, 8)
                        .padding(.vertical, 6)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .background(ToolrollPalette.field, in: RoundedRectangle(cornerRadius: DesignTokens.radiusSm, style: .continuous))
                    }

                    if let removed = terms?.change.remove, !removed.isEmpty {
                        Text("Remove access to \(removed.joined(separator: ", "))")
                            .font(DesignTokens.typeCallout)
                            .fixedSize(horizontal: false, vertical: true)
                    }
                    ForEach([openNetworkWarning, loopbackWarning].compactMap { $0 }, id: \.self) { warning in
                        Label(warning, systemImage: "exclamationmark.triangle")
                            .font(DesignTokens.typeHeadline)
                            .foregroundStyle(ToolrollPalette.ink)
                            .fixedSize(horizontal: false, vertical: true)
                    }

                    if request.kind == .worktreeSetup, let cmd = request.params.command, !cmd.isEmpty {
                        Text(cmd)
                            .font(.system(size: 11.5, design: .monospaced))
                            .foregroundStyle(ToolrollPalette.ink)
                            .padding(.horizontal, 8)
                            .padding(.vertical, 5)
                            .background(ToolrollPalette.field, in: RoundedRectangle(cornerRadius: DesignTokens.radiusSm, style: .continuous))
                            .textSelection(.enabled)
                    }
                }

                Spacer(minLength: 10)
            }

            HStack(spacing: 8) {
                Button {
                    withAnimation(reduceMotion ? nil : WorkspaceThemeEngine.shared.snappyAnimation) {
                        showDetails.toggle()
                    }
                } label: {
                    HStack(spacing: 4) {
                        Image(systemName: showDetails ? "chevron.down" : "chevron.right")
                            .font(.system(size: 9, weight: .semibold))
                        Text("Details")
                            .font(.system(size: 11.5, weight: .medium))
                    }
                    .foregroundStyle(ToolrollPalette.muted)
                    .padding(.horizontal, 6)
                    .padding(.vertical, 3)
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .toolrollHoverSurface(cornerRadius: 5, isSelected: false)

                Spacer()

                Button("Not now") {
                    store.declineAgentRequest(request)
                }
                .buttonStyle(KitButtonStyle(.ghost, compact: true))
                .disabled(isBusy)

                if canApprove {
                    Button {
                        handleApproveTap()
                    } label: {
                        HStack(spacing: 5) {
                            if isBusy {
                                ProgressView().controlSize(.mini)
                            }
                            Text(isBusy ? "Allowing…" : approveButtonLabel)
                        }
                    }
                    .buttonStyle(KitButtonStyle(.primary, compact: true))
                    .disabled(isBusy)
                }
            }
            .padding(.leading, 14)

            if showDetails {
                VStack(alignment: .leading, spacing: 5) {
                    HairlineDivider()
                    detailRow("Project", request.projectName)
                    detailRow("Requested by", request.requester)
                    if let terms {
                        detailRow("Current rules", AgentNetworkRequestTerms.describe(terms.before))
                        detailRow("After allowing", AgentNetworkRequestTerms.describe(terms.after))
                    } else if let applied = request.appliedWords {
                        detailRow("Action", applied)
                    }
                }
                .padding(.leading, 17)
                .padding(.top, 2)
            }

            if let errorMessage {
                Text(errorMessage)
                    .font(.system(size: 11.5))
                    .foregroundStyle(ToolrollPalette.danger)
                    .padding(.leading, 17)
            }
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 10)
        .background(ToolrollPalette.raised, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
        .task(id: request) {
            terms = nil
            errorMessage = nil
            termsRead = false
            stepUpPrompt = nil
            await readTerms()
        }
        .sheet(item: store.whileCurrent($stepUpPrompt)) { prompt in
            StepUpConfirmationSheet(
                store: store,
                pressed: prompt.pressed,
                title: plainTitle,
                message: prompt.message,
                confirmLabel: approveButtonLabel,
                onTouchID: store.isTouchIDEnabled ? {
                    guard let pw = await store.unlockPasswordWithTouchID(
                        reason: "Allow change for \(request.projectName)"
                    ) else {
                        return "Cancelled."
                    }
                    return await submitWithPassword(pw, prompt: prompt)
                } : nil,
                onSubmitPassword: { pw in
                    await submitWithPassword(pw, prompt: prompt)
                }
            )
        }
    }

    private func detailRow(_ label: String, _ value: String) -> some View {
        HStack(alignment: .top, spacing: 8) {
            Text(label)
                .font(.system(size: 11, weight: .medium))
                .foregroundStyle(ToolrollPalette.muted)
                .frame(width: 92, alignment: .leading)
            Text(value)
                .font(.system(size: 11, design: .monospaced))
                .foregroundStyle(ToolrollPalette.ink.opacity(0.85))
                .textSelection(.enabled)
                .fixedSize(horizontal: false, vertical: true)
        }
    }

    private func readTerms() async {
        guard request.kind == .network else { return }
        let pressed = store.pressed
        let fetched = await store.networkRequestTerms(for: request)
        guard !Task.isCancelled, store.isCurrent(pressed) else { return }
        terms = fetched
        termsRead = true
    }

    private func handleApproveTap() {
        guard !isBusy, canApprove else { return }
        errorMessage = nil
        let pressed = store.pressed
        let shown = Approval(request: request, terms: terms)
        submitting = true
        Task {
            defer { submitting = false }
            guard store.isCurrent(pressed), store.pendingAgentRequests.contains(request), terms == shown.terms else { return }
            let reply = await store.approveAgentRequest(request, terms: shown.terms, on: pressed)
            guard store.isCurrent(pressed) else { return }
            if reply == .cancelled {
                stepUpPrompt = PasswordRequest(subject: shown, message: "Enter your password to allow this change.", pressed: pressed)
            } else {
                stepUpPrompt = store.passwordRequest(shown, after: reply, on: pressed)
                if stepUpPrompt == nil { errorMessage = await problem(after: reply) }
            }
        }
    }

    private func submitWithPassword(_ password: String, prompt: PasswordRequest<Approval>) async -> String? {
        let shown = prompt.subject
        guard store.pendingAgentRequests.contains(shown.request), shown.terms == terms else {
            return "This request changed. Review it again."
        }
        let reply = await store.approveAgentRequest(shown.request, terms: shown.terms, typedPassword: password, on: prompt.pressed)
        return await problem(after: reply)
    }

    private func problem(after reply: ApprovalReply) async -> String? {
        if reply.problem == AgentNetworkRequestTerms.changedRefusal {
            stepUpPrompt = nil
            terms = nil
            errorMessage = nil
            termsRead = false
            await readTerms()
            return "This request changed. Review it again."
        }
        if reply.problem == AgentNetworkRequestTerms.oldRefusal {
            terms = nil
            termsRead = true
        }
        return reply.problem
    }
}
