import SwiftUI
import ToolrollCompanionCore
import ToolrollSharedUI

struct PhoneWhatsNew: View {
    let appState: CompanionAppState
    @Environment(\.toolrollThemeColors) private var colors

    var body: some View {
        Group {
            if appState.whatsNewAvailability != .connecting {
                WhatsNewView { before in try await appState.whatsNew(before: before) }
            } else if appState.isOffline {
                ContentUnavailableView {
                    Label("Mac unreachable", systemImage: "wifi.slash")
                } actions: {
                    Button("Try again") { Task { await appState.retry() } }
                }
            } else {
                ProgressView("Loading updates…")
            }
        }
        .id(appState.chatScope)
        .foregroundStyle(ToolrollTheme.ink)
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .background(colors.surfaceWindow)
        .navigationTitle("What's new")
        .navigationBarTitleDisplayMode(.inline)
    }
}

struct PhoneUpdateLink<Fallback: View>: View {
    let appState: CompanionAppState
    let feature: String
    @ViewBuilder let fallback: () -> Fallback
    @State private var showing = false

    var body: some View {
        if appState.supportsUpdates, let mac = appState.activeMacID {
            VStack(spacing: DesignTokens.spaceSm) {
                Text(verbatim: feature + " needs a newer version of Toolroll.")
                    .font(DesignTokens.typeFootnote)
                    .multilineTextAlignment(.center)
                Button("Check for updates") { showing = true }
                    .frame(minHeight: DesignTokens.targetTouch)
                    .sheet(isPresented: $showing) { UpdateSheet(appState: appState, targetMacID: mac) }
            }
        } else {
            fallback()
        }
    }
}

/// Toolroll update sheet (triage A51):
/// reached from Settings → Paired Mac or a `toolroll://updates` deep link.
/// Every mutating action confirms with a fresh Face ID / passkey assertion bound to the exact attemptId and versions.
struct UpdateSheet: View {
    @Bindable var appState: CompanionAppState
    /// The paired Mac this sheet is scoped to. Reads and actions refuse (and the sheet dismisses) if the active Mac changes.
    let targetMacID: String
    @Environment(\.dismiss) private var dismiss
    @Environment(\.toolrollAppearance) private var appearance

    private var isTargetMacActive: Bool {
        appState.activeMacID == targetMacID
    }

    var embedded = false

    var body: some View {
        if embedded {
            screen
        } else {
            NavigationStack { screen }
                .themedSheetBackground()
                .presentationDetents([.large])
        }
    }

    private var screen: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 14) {
                if !isTargetMacActive {
                    EmptyView()
                } else if let status = appState.lastUpdateStatus {
                    let model = UpdateSheetModel(status: status, macName: appState.workspaceLabel)
                    statusCard(model)
                    actionSection(model)
                } else if appState.updateLoading || appState.connection == .connecting {
                    HStack(spacing: 10) {
                        ProgressView()
                        Text("Checking Toolroll updates…")
                            .font(.subheadline)
                            .foregroundStyle(ToolrollTheme.muted)
                    }
                    .frame(maxWidth: .infinity, minHeight: 88)
                    .card()
                } else if let error = appState.updateError {
                    errorCard(error)
                } else {
                    Text(appState.canRunActions && !appState.supportsUpdates
                         ? "Toolroll updates can only be managed by an instance operator on a current Toolroll build."
                         : "Open Updates while connected to your Mac to check for Toolroll updates.")
                        .font(.subheadline)
                        .foregroundStyle(ToolrollTheme.muted)
                        .padding(16)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .card()
                }
            }
            .padding(.horizontal, 16)
            .padding(.top, 12)
            .padding(.bottom, 32)
        }
        .background(ToolrollTheme.paper.ignoresSafeArea())
        .overlay(alignment: .top) { SigningBanner(wording: appState.signingWording) }
        .navigationTitle("Toolroll updates")
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            ToolbarItem(placement: .primaryAction) {
                Button {
                    Task { await appState.refreshUpdateStatus(quiet: false, forMac: targetMacID) }
                } label: {
                    Image(systemName: "arrow.clockwise")
                }
                .disabled(!isTargetMacActive || appState.updateLoading || appState.actionInFlight || !appState.canRunActions)
                .accessibilityLabel("Refresh update status")
            }
            if !embedded {
                ToolbarItem(placement: .confirmationAction) {
                    Button("Done") { dismiss() }
                }
            }
        }
        .onAppear {
            if !isTargetMacActive { dismiss() }
        }
        .onChange(of: appState.activeMacID) { _, active in
            if active != targetMacID { dismiss() }
        }
        .task(id: "\(targetMacID)#\(appState.updateTick)") {
            guard isTargetMacActive else { dismiss(); return }
            if appState.lastUpdateStatus == nil || appState.canRunActions {
                await appState.refreshUpdateStatus(quiet: appState.lastUpdateStatus != nil, forMac: targetMacID)
            }
        }
    }

    @ViewBuilder
    private func statusCard(_ model: UpdateSheetModel) -> some View {
        let state = model.status
        VStack(alignment: .leading, spacing: 12) {
            HStack(alignment: .center, spacing: 8) {
                Text(model.versionTransition ?? "Toolroll \(state.from)")
                    .font(.caption.weight(.semibold).monospacedDigit())
                    .foregroundStyle(ToolrollTheme.muted)
                Spacer(minLength: 8)
                statusBadge(model)
            }

            VStack(alignment: .leading, spacing: 4) {
                Text(model.restartingBannerLine ?? model.primaryLine)
                    .font(.system(size: 17, weight: .semibold))
                    .foregroundStyle(ToolrollTheme.ink)
                    .fixedSize(horizontal: false, vertical: true)
                    .accessibilityAddTraits(.isHeader)

                if !model.secondaryLine.isEmpty {
                    Text(model.secondaryLine)
                        .font(.subheadline)
                        .foregroundStyle(ToolrollTheme.body)
                        .fixedSize(horizontal: false, vertical: true)
                }
            }

            if let feedback = appState.updateError {
                Text(feedback)
                    .font(.footnote)
                    .foregroundStyle(ToolrollTheme.danger)
                    .fixedSize(horizontal: false, vertical: true)
            }

            if model.showsSteps && !state.steps.isEmpty {
                Divider().overlay(ToolrollTheme.hairline)
                VStack(alignment: .leading, spacing: 8) {
                    ForEach(state.steps) { step in
                        HStack(spacing: 10) {
                            stepIcon(step.status)
                            Text(step.label)
                                .font(.footnote.weight(step.status == .current ? .semibold : .regular))
                                .foregroundStyle(step.status == .pending ? ToolrollTheme.muted : ToolrollTheme.ink)
                            Spacer()
                        }
                    }
                }
            }

            if model.notesAreInstalled && appState.whatsNewAvailability != .unsupported {
                Divider().overlay(ToolrollTheme.hairline)
                NavigationLink { PhoneWhatsNew(appState: appState) } label: { notesLabel("chevron.forward") }
            } else if let notesURL = model.notesURL {
                Divider().overlay(ToolrollTheme.hairline)
                Link(destination: notesURL) { notesLabel("arrow.up.right") }
            }
        }
        .padding(16)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(ToolrollTheme.surface, in: RoundedRectangle(cornerRadius: 14, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: 14, style: .continuous)
                .strokeBorder(
                    model.usesNeedsYouTone ? appearance.tint : ToolrollTheme.border,
                    lineWidth: model.usesNeedsYouTone ? 1.5 : 1
                )
        )
    }

    private func notesLabel(_ symbol: String) -> some View {
        HStack {
            Text("What's new").font(.subheadline.weight(.medium)).foregroundStyle(ToolrollTheme.ink)
            Spacer()
            Image(systemName: symbol)
                .font(.caption.weight(.semibold))
                .foregroundStyle(ToolrollTheme.muted)
                .accessibilityHidden(true)
        }
        .frame(minHeight: 44)
        .contentShape(Rectangle())
    }

    @ViewBuilder
    private func statusBadge(_ model: UpdateSheetModel) -> some View {
        switch model.emphasis {
        case .needsYou:
            StatusLabel(word: model.status.state == .needsAttention ? "Needs attention" : "Security release", tone: .needs)
        case .live:
            StatusGlyph(tone: .live)
        case .done:
            Circle()
                .fill(ToolrollTheme.success)
                .frame(width: 7, height: 7)
                .accessibilityHidden(true)
        case .failed:
            Circle()
                .fill(ToolrollTheme.danger)
                .frame(width: 7, height: 7)
                .accessibilityHidden(true)
        case .neutral:
            EmptyView()
        }
    }

    @ViewBuilder
    private func stepIcon(_ status: UpdateStepStatus) -> some View {
        switch status {
        case .done:
            Image(systemName: "checkmark.circle.fill")
                .font(.footnote)
                .foregroundStyle(ToolrollTheme.success)
                .frame(width: 16)
        case .current:
            Circle()
                .fill(ToolrollTheme.info)
                .frame(width: 8, height: 8)
                .frame(width: 16)
        case .pending:
            Circle()
                .strokeBorder(ToolrollTheme.controlLine, lineWidth: 1.5)
                .frame(width: 8, height: 8)
                .frame(width: 16)
        }
    }

    @ViewBuilder
    private func actionSection(_ model: UpdateSheetModel) -> some View {
        if model.status.state == .restarting || appState.isRestartingUpdate {
            EmptyView()
        } else if !appState.canRunActions {
            HStack(spacing: 8) {
                Image(systemName: "wifi.slash").font(.footnote).accessibilityHidden(true)
                Text("Paused · your Mac is offline").font(.subheadline.weight(.medium))
            }
            .foregroundStyle(ToolrollTheme.muted)
            .frame(maxWidth: .infinity, minHeight: 52)
            .card(radius: 12)
        } else if appState.passkeyStatus?.registered == false && !model.actions.isEmpty {
            ApprovalsNeedPasskeyCard(appState: appState)
        } else if !model.actions.isEmpty {
            VStack(spacing: 10) {
                ForEach(model.actions) { action in
                    actionButton(action)
                }
            }
        }
    }

    @ViewBuilder
    private func actionButton(_ action: UpdateSheetModel.Action) -> some View {
        let label = Text(action.title)
            .lineLimit(1)
            .minimumScaleFactor(0.85)
        if action.isPrimary {
            Button {
                Task { await appState.performUpdateAction(action, forMac: targetMacID) }
            } label: {
                label
            }
            .buttonStyle(SignalButtonStyle(busy: appState.actionInFlight))
            .disabled(!isTargetMacActive || appState.actionInFlight || !appState.canRunActions)
            .accessibilityLabel(action.title)
        } else {
            Button {
                Task { await appState.performUpdateAction(action, forMac: targetMacID) }
            } label: {
                label
            }
            .buttonStyle(OutlineButtonStyle(compact: false))
            .disabled(!isTargetMacActive || appState.actionInFlight || !appState.canRunActions)
            .accessibilityLabel(action.title)
        }
    }

    private func errorCard(_ message: String) -> some View {
        VStack(alignment: .leading, spacing: 10) {
            Text(message)
                .font(.subheadline)
                .foregroundStyle(ToolrollTheme.body)
                .fixedSize(horizontal: false, vertical: true)
            Button("Try again") {
                Task { await appState.refreshUpdateStatus(quiet: false, forMac: targetMacID) }
            }
            .buttonStyle(OutlineButtonStyle(compact: true))
            .disabled(!isTargetMacActive || appState.updateLoading || !appState.canRunActions)
        }
        .padding(16)
        .frame(maxWidth: .infinity, alignment: .leading)
        .card()
    }
}

/// Calm restart continuity card shown in place of `OfflineCard` while the paired Mac is in its restart window.
struct RestartingCard: View {
    let appState: CompanionAppState

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            HStack(spacing: 8) {
                StatusGlyph(tone: .live)
                Text(appState.restartingBannerLine ?? "Restarting \(appState.workspaceLabel)…")
                    .font(.system(size: 16, weight: .semibold))
                    .foregroundStyle(ToolrollTheme.ink)
                    .fixedSize(horizontal: false, vertical: true)
                    .accessibilityAddTraits(.isHeader)
            }
            if let secondary = appState.restartingSecondaryLine {
                Text(secondary)
                    .font(.subheadline)
                    .foregroundStyle(ToolrollTheme.body)
                    .fixedSize(horizontal: false, vertical: true)
            }
        }
        .padding(16)
        .frame(maxWidth: .infinity, alignment: .leading)
        .card()
        .accessibilityElement(children: .combine)
    }
}
