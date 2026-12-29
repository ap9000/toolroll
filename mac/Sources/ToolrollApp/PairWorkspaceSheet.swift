import AppKit
import SwiftUI
import ToolrollCore
import ToolrollSharedUI

public struct PairWorkspaceSheet: View {
    private enum FocusField {
        case origin
        case token
    }

    @Bindable var store: WorkbenchStore
    @Environment(\.dismiss) private var dismiss
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    @State private var origin: String = ""
    @State private var pairCode: String?
    @State private var errorText: String?
    @State private var isWorking: Bool = false
    @State private var pollTask: Task<Void, Never>?

    @State private var showManualToken: Bool = false
    @State private var manualToken: String = ""
    @State private var manualAccount: String = ""
    @FocusState private var focusedField: FocusField?

    public init(store: WorkbenchStore) {
        self.store = store
    }

    public var body: some View {
        VStack(alignment: .leading, spacing: 16) {
            HStack {
                VStack(alignment: .leading, spacing: 2) {
                    Text("Connect remote workspace")
                        .font(DesignTokens.typeTitle2)
                        .foregroundStyle(ToolrollPalette.ink)
                        .accessibilityAddTraits(.isHeader)
                    Text("Pair with a team server or another machine running Toolroll.")
                        .font(DesignTokens.typeCallout)
                        .foregroundStyle(ToolrollPalette.muted)
                }
                Spacer()
                Button {
                    pollTask?.cancel()
                    pollTask = nil
                    manualToken = ""
                    store.isPairSheetOpen = false
                    dismiss()
                } label: {
                    Image(systemName: "xmark")
                        .font(DesignTokens.typeFootnote.weight(.semibold))
                        .foregroundStyle(ToolrollPalette.muted)
                        .padding(6)
                }
                .buttonStyle(.plain)
                .accessibilityLabel("Close")
                .keyboardShortcut(.cancelAction)
            }

            if store.isLocalSession {
                HStack(spacing: 7) {
                    StatusGlyph(tone: .finished)
                    Text("Connected to this Mac (\(store.activeProfile.origin.replacingOccurrences(of: "http://", with: ""))).")
                        .font(DesignTokens.typeCallout)
                        .foregroundStyle(ToolrollPalette.muted)
                }
                .padding(.horizontal, 10)
                .padding(.vertical, 8)
                .frame(maxWidth: .infinity, alignment: .leading)
                .background(ToolrollPalette.raised, in: RoundedRectangle(cornerRadius: DesignTokens.radiusSm, style: .continuous))
            }

            VStack(alignment: .leading, spacing: 5) {
                Text("Workspace URL")
                    .font(DesignTokens.typeFootnote.weight(.medium))
                    .foregroundStyle(ToolrollPalette.muted)
                TextField("https://toolroll.yourteam.com", text: $origin)
                    .focused($focusedField, equals: .origin)
                    .accessibilityLabel("Workspace URL")
                    .toolrollField()
                    .font(DesignTokens.typeMono)
                    .disabled(isWorking)
                    .onChange(of: origin) { manualToken = "" }
                    .onSubmit {
                        if showManualToken { focusedField = .token } else { startPairing() }
                    }
            }

            if let code = pairCode {
                VStack(spacing: 6) {
                    Text("Confirm this code in your browser")
                        .font(DesignTokens.typeCallout)
                        .foregroundStyle(ToolrollPalette.muted)
                    Text(code)
                        .font(.system(size: 26, weight: .bold, design: .monospaced))
                        .tracking(2)
                        .foregroundStyle(ToolrollPalette.ink)
                        .textSelection(.enabled)
                }
                .padding(16)
                .frame(maxWidth: .infinity)
                .background(ToolrollPalette.raised, in: RoundedRectangle(cornerRadius: DesignTokens.radiusMd, style: .continuous))
            }

            VStack(alignment: .leading, spacing: 10) {
                Button {
                    pollTask?.cancel()
                    pollTask = nil
                    isWorking = false
                    pairCode = nil
                    errorText = nil
                    manualToken = ""
                    withAnimation(reduceMotion ? nil : .easeOut(duration: DesignTokens.motionFast)) {
                        showManualToken.toggle()
                    }
                    focusedField = showManualToken ? .token : .origin
                } label: {
                    HStack(spacing: 5) {
                        Image(systemName: showManualToken ? "chevron.down" : "chevron.right")
                            .font(DesignTokens.typeCaption.weight(.semibold))
                            .accessibilityHidden(true)
                        Text("Use an API token")
                            .font(DesignTokens.typeCallout)
                    }
                    .foregroundStyle(ToolrollPalette.muted)
                }
                .buttonStyle(.plain)

                if showManualToken {
                    VStack(spacing: 8) {
                        SecureField("Bearer token (tr_tok_…)", text: $manualToken)
                            .focused($focusedField, equals: .token)
                            .accessibilityLabel("API token")
                            .toolrollField()
                            .font(DesignTokens.typeMono)
                            .onSubmit { saveManualProfile() }

                        TextField("Account name (optional)", text: $manualAccount)
                            .accessibilityLabel("Account name")
                            .toolrollField()
                            .font(DesignTokens.typeMono)
                            .onSubmit { saveManualProfile() }
                    }
                }
            }

            if let errorText {
                Text(errorText)
                    .font(DesignTokens.typeCallout)
                    .foregroundStyle(ToolrollPalette.danger)
                    .fixedSize(horizontal: false, vertical: true)
            }

            HStack {
                Spacer()
                if isWorking {
                    ProgressView()
                        .controlSize(.small)
                        .accessibilityHidden(true)
                }
                if showManualToken {
                    Button("Connect with token") {
                        saveManualProfile()
                    }
                    .buttonStyle(KitButtonStyle(.primary))
                    .keyboardShortcut(.defaultAction)
                    .disabled(origin.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || manualToken.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                } else {
                    Button {
                        startPairing()
                    } label: {
                        HStack(spacing: 5) {
                            Text(isWorking ? "Waiting for browser…" : "Continue")
                            if !isWorking {
                                Image(systemName: "arrow.right")
                                    .font(DesignTokens.typeFootnote.weight(.semibold))
                                    .accessibilityHidden(true)
                            }
                        }
                    }
                    .buttonStyle(KitButtonStyle(.primary))
                    .keyboardShortcut(.defaultAction)
                    .disabled(isWorking || origin.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                }
            }
        }
        .padding(22)
        .frame(width: 440)
        .workspaceBackground()
        .onAppear {
            focusedField = .origin
        }
        .onDisappear {
            pollTask?.cancel()
            pollTask = nil
            manualToken = ""
        }
    }

    private func normalizedTargetOrigin() -> String {
        let raw = origin.trimmingCharacters(in: .whitespacesAndNewlines)
        if raw.hasPrefix("http://") || raw.hasPrefix("https://") { return raw }
        if raw.hasPrefix("127.0.0.1") || raw.hasPrefix("localhost") { return "http://\(raw)" }
        return "https://\(raw)"
    }

    private func derivedProfileName(from urlStr: String) -> String {
        if let host = URL(string: urlStr)?.host, !host.isEmpty {
            return host.replacingOccurrences(of: ".", with: "-")
        }
        return "remote"
    }

    private func startPairing() {
        guard !isWorking, !showManualToken, !origin.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return }
        pollTask?.cancel()
        isWorking = true
        errorText = nil

        let targetOrigin = normalizedTargetOrigin()
        let targetName = derivedProfileName(from: targetOrigin)

        pollTask = Task { [pressed = store.pressed] in
            defer {
                if !Task.isCancelled {
                    isWorking = false
                    pairCode = nil
                }
            }
            do {
                guard !Task.isCancelled, store.isCurrent(pressed) else { return }
                let started = try await ToolrollClient.startDevicePairing(origin: targetOrigin, label: store.activeProfile.isDemo ? "Toolroll Mac" : (Host.current().localizedName ?? "Toolroll Mac"))
                guard !Task.isCancelled, store.isCurrent(pressed) else { return }
                let base = try ToolrollClient.normalizedOrigin(targetOrigin)
                guard let url = URL(string: started.verifyPath, relativeTo: base)?.absoluteURL,
                      LocalConsoleConnector.matchesOrigin(url, expected: base),
                      url.user == nil, url.password == nil, NSWorkspace.shared.open(url) else {
                    errorText = "Couldn’t open the confirmation page. Check the workspace URL and try again."
                    return
                }
                pairCode = started.userCode

                for _ in 0..<120 {
                    if Task.isCancelled { return }
                    try await Task.sleep(nanoseconds: 2_000_000_000)
                    guard store.isCurrent(pressed) else { return }
                    let polled = try await ToolrollClient.pollDevicePairing(
                        origin: targetOrigin,
                        pairId: started.pairId,
                        pollSecret: started.pollSecret
                    )
                    guard !Task.isCancelled, store.isCurrent(pressed) else { return }
                    if polled.status == "approved", let tok = polled.token, !tok.isEmpty {
                        let prof = ConnectionProfile(
                            name: targetName,
                            origin: targetOrigin,
                            account: polled.account ?? "member",
                            token: tok,
                            workspaceId: polled.workspaceId,
                            recoveryGeneration: polled.recoveryGeneration,
                            label: polled.label ?? targetName,
                            isDemo: false
                        )
                        await save(prof)
                        return
                    }
                    if polled.status == "expired" || polled.status == "denied" {
                        errorText = "Pairing \(polled.status). Try again."
                        isWorking = false
                        return
                    }
                }
                errorText = "Pairing timed out. Try again."
                isWorking = false
            } catch {
                guard !Task.isCancelled, store.isCurrent(pressed) else { return }
                errorText = error.localizedDescription
            }
        }
    }

    private func save(_ profile: ConnectionProfile) async {
        pollTask = nil
        await store.savePairedProfile(profile)
        if !Task.isCancelled && store.isPairSheetOpen {
            errorText = store.notice?.message ?? "Couldn’t save this workspace."
            isWorking = false
        }
    }

    private func saveManualProfile() {
        guard showManualToken, !isWorking, !origin.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
              !manualToken.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return }
        let targetOrigin = normalizedTargetOrigin()
        let targetName = derivedProfileName(from: targetOrigin)
        do {
            _ = try ToolrollClient.normalizedOrigin(targetOrigin)
            let trimmedToken = manualToken.trimmingCharacters(in: .whitespacesAndNewlines)
            let prof = ConnectionProfile(
                name: targetName,
                origin: targetOrigin,
                account: manualAccount.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? "member" : manualAccount.trimmingCharacters(in: .whitespacesAndNewlines),
                token: trimmedToken,
                label: targetName,
                isDemo: false
            )
            manualToken = ""
            isWorking = true
            pollTask = Task { [pressed = store.pressed] in
                guard !Task.isCancelled, store.isCurrent(pressed) else { return }
                await save(prof)
            }
        } catch {
            errorText = error.localizedDescription
        }
    }
}
