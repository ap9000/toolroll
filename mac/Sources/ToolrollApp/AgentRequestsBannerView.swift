import SwiftUI
import ToolrollCore

public struct AgentRequestsBannerView: View {
    @Bindable var store: WorkbenchStore

    public init(store: WorkbenchStore) {
        self.store = store
    }

    public var body: some View {
        if !store.pendingAgentRequests.isEmpty {
            VStack(spacing: 8) {
                ForEach(store.pendingAgentRequests) { request in
                    AgentRequestRowCard(store: store, request: request)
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
    @State private var stepUpPrompt: PasswordRequest<AgentRequest>? = nil

    private var canApprove: Bool {
        request.kind == .network ? terms != nil : request.appliedWords != nil
    }

    private var isBusy: Bool {
        store.resolvingAgentRequestId == request.id
    }

    private var plainTitle: String {
        switch request.kind {
        case .network:
            let added = terms?.change.add ?? request.params.hosts ?? []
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
                let localNote = terms.after.loopback == "any"
                    ? "Local services will also be reachable."
                    : "Applies to future builds in \(request.projectName). Local services stay blocked."
                return trimmedWhy.isEmpty ? localNote : "\(trimmedWhy) \(localNote)"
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
            return "Allow for \(request.projectName)"
        case .worktreeSetup:
            return "Approve setup"
        case .liveView:
            return "Allow"
        }
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack(alignment: .top, spacing: 10) {
                Circle()
                    .fill(ToolrollPalette.tint)
                    .frame(width: 7, height: 7)
                    .padding(.top, 5)

                VStack(alignment: .leading, spacing: 4) {
                    Text(plainTitle)
                        .font(.system(size: 13, weight: .semibold))
                        .foregroundStyle(ToolrollPalette.ink)
                        .fixedSize(horizontal: false, vertical: true)

                    Text(plainSummary)
                        .font(.system(size: 12))
                        .foregroundStyle(ToolrollPalette.muted)
                        .fixedSize(horizontal: false, vertical: true)

                    if request.kind == .worktreeSetup, let cmd = request.params.command, !cmd.isEmpty {
                        Text(cmd)
                            .font(.system(size: 11.5, design: .monospaced))
                            .foregroundStyle(ToolrollPalette.ink)
                            .padding(.horizontal, 8)
                            .padding(.vertical, 5)
                            .background(ToolrollPalette.raised, in: RoundedRectangle(cornerRadius: 6, style: .continuous))
                            .textSelection(.enabled)
                    }
                }

                Spacer(minLength: 10)
            }

            HStack(spacing: 8) {
                Button {
                    withAnimation(WorkspaceThemeEngine.shared.snappyAnimation) {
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
        .task(id: request) { await readTerms() }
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
                    return await submitWithPassword(pw, on: prompt.pressed)
                } : nil,
                onSubmitPassword: { pw in
                    await submitWithPassword(pw, on: prompt.pressed)
                }
            )
            .dismissSheetOnOutsideClick()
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
        terms = await store.networkRequestTerms(for: request)
        termsRead = true
    }

    private func handleApproveTap() {
        errorMessage = nil
        let pressed = store.pressed
        if store.requireApprovalConfirmation {
            if store.isTouchIDEnabled {
                Task {
                    guard let pw = await store.unlockPasswordWithTouchID(
                        reason: "Allow change for \(request.projectName)"
                    ) else { return }
                    if let err = await submitWithPassword(pw, on: pressed) {
                        errorMessage = err
                    }
                }
            } else {
                stepUpPrompt = PasswordRequest(subject: request, message: "Enter your password to allow this change.", pressed: pressed)
            }
            return
        }

        Task {
            let reply = await store.approveAgentRequest(request, terms: terms, on: pressed)
            stepUpPrompt = store.passwordRequest(request, after: reply, on: pressed)
            if stepUpPrompt == nil, reply != .cancelled { errorMessage = await problem(after: reply) }
        }
    }

    private func submitWithPassword(_ password: String, on pressed: Pressed) async -> String? {
        await problem(after: store.approveAgentRequest(request, terms: terms, typedPassword: password, on: pressed))
    }

    private func problem(after reply: ApprovalReply) async -> String? {
        if reply.problem == AgentNetworkRequestTerms.changedRefusal {
            terms = nil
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
