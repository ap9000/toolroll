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
    @State private var stepUpPrompt: String? = nil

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
                    .fill(ToolrollPalette.signal)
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
                            .background(ToolrollPalette.codeBg, in: RoundedRectangle(cornerRadius: 6, style: .continuous))
                            .overlay(RoundedRectangle(cornerRadius: 6, style: .continuous).strokeBorder(ToolrollPalette.line, lineWidth: 1))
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
        .overlay(
            RoundedRectangle(cornerRadius: 10, style: .continuous)
                .strokeBorder(ToolrollPalette.line, lineWidth: 1)
        )
        .task(id: request) { await readTerms() }
        .sheet(isPresented: Binding(
            get: { stepUpPrompt != nil },
            set: { if !$0 { stepUpPrompt = nil } }
        )) {
            StepUpConfirmationSheet(
                store: store,
                title: plainTitle,
                message: stepUpPrompt ?? "Confirm to allow this change.",
                confirmLabel: approveButtonLabel,
                onTouchID: store.isTouchIDEnabled ? {
                    guard let pw = await store.unlockPasswordWithTouchID(
                        reason: "Allow change for \(request.projectName)"
                    ) else {
                        return "Cancelled."
                    }
                    return await submitWithPassword(pw)
                } : nil,
                onSubmitPassword: { pw in
                    await submitWithPassword(pw)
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
        if store.requireApprovalConfirmation {
            if store.isTouchIDEnabled {
                Task {
                    guard let pw = await store.unlockPasswordWithTouchID(
                        reason: "Allow change for \(request.projectName)"
                    ) else { return }
                    if let err = await submitWithPassword(pw) {
                        errorMessage = err
                    }
                }
            } else {
                stepUpPrompt = "Enter your password to allow this change."
            }
            return
        }

        Task {
            let shown = terms
            let res = await store.approveAgentRequest(request, terms: shown, typedPassword: nil)
            await handleResult(res)
        }
    }

    private func submitWithPassword(_ password: String) async -> String? {
        let shown = terms
        let res = await store.approveAgentRequest(request, terms: shown, typedPassword: password)
        if res.ok {
            return nil
        }
        if res.message == AgentNetworkRequestTerms.changedRefusal {
            terms = nil
            termsRead = false
            await readTerms()
            return "This request changed. Review it again."
        }
        if res.message == AgentNetworkRequestTerms.oldRefusal {
            terms = nil
            termsRead = true
            return res.message
        }
        return res.message
    }

    private func handleResult(_ res: (ok: Bool, message: String)) async {
        if res.ok {
            return
        }
        if res.message == AgentNetworkRequestTerms.changedRefusal {
            terms = nil
            termsRead = false
            await readTerms()
            errorMessage = "This request changed. Review it again."
            return
        }
        if res.message == AgentNetworkRequestTerms.oldRefusal {
            terms = nil
            termsRead = true
            errorMessage = res.message
            return
        }
        if WorkbenchStore.isStepUpRefusalMessage(res.message) {
            stepUpPrompt = res.message
            return
        }
        if res.message != "Cancelled." {
            errorMessage = res.message
        }
    }
}
