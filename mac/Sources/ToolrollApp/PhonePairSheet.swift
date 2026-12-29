import AppKit
import CoreImage
import CoreImage.CIFilterBuiltins
import SwiftUI
import ToolrollCore
import ToolrollSharedUI

struct PhonePairSheet: View {
    @Bindable var store: WorkbenchStore
    @Environment(\.dismiss) private var dismiss

    @State private var selectedChannel: PhoneChannel = .telegram
    @State private var channelStatuses: [PhoneChannel: PhoneChannelStatus] = [:]
    @State private var isLoadingStatus: Bool = false
    @State private var isSubmitting: Bool = false
    @State private var loadError: String? = nil
    @State private var feedbackMessage: String? = nil
    @State private var feedbackIsError: Bool = false

    @State private var telegramBotToken: String = ""
    @State private var slackAppToken: String = ""
    @State private var slackBotToken: String = ""
    @State private var discordBotToken: String = ""
    @State private var teamsAppId: String = ""
    @State private var teamsTenant: String = ""
    @State private var teamsSecret: String = ""
    @State private var passwordInput: String = ""

    @State private var copiedCode: Bool = false
    @State private var copiedURL: Bool = false
    @State private var submission: Task<Void, Never>?
    private static let codeLifetime: Duration = .seconds(600)
    @State private var expiry: [PhoneChannel: ContinuousClock.Instant] = [:]
    @FocusState private var focusedField: FocusField?

    private enum FocusField {
        case credential
        case password
    }

    private var currentStatus: PhoneChannelStatus {
        channelStatuses[selectedChannel] ?? PhoneChannelStatus(
            channel: selectedChannel,
            botConnected: false,
            isPaired: false
        )
    }

    private var mobileURL: String? {
        guard !store.activeProfile.isDemo, store.client != nil,
              let url = try? ToolrollClient.normalizedOrigin(store.activeProfile.origin),
              url.scheme == "https", let host = url.host?.lowercased(),
              !LocalConsoleConnector.isLoopbackHost(host), host != "[::1]",
              url.user == nil, url.password == nil, url.query == nil, url.fragment == nil else { return nil }
        return url.absoluteString
    }

    private var pairedChannelsCount: Int {
        channelStatuses.values.filter(\.isPaired).count
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 14) {
            HStack(alignment: .firstTextBaseline) {
                Text("Connect a chat app")
                    .font(DesignTokens.typeTitle2)
                    .accessibilityAddTraits(.isHeader)
                Spacer()
                if pairedChannelsCount > 0 {
                    StatusChip(tone: .finished, label: "\(pairedChannelsCount) connected")
                }
                Button("Done") {
                    submission?.cancel()
                    wipeSecrets()
                    dismiss()
                }
                .buttonStyle(KitButtonStyle(.ghost, compact: true))
                .keyboardShortcut(.cancelAction)
            }

            HStack(spacing: 6) {
                ForEach(PhoneChannel.allCases) { channel in
                    channelTab(channel)
                }
            }

            HairlineDivider()

            ScrollView {
                VStack(alignment: .leading, spacing: 14) {
                    if let loadError {
                        HStack(spacing: 8) {
                            Image(systemName: "exclamationmark.triangle.fill")
                                .font(DesignTokens.typeCallout)
                                .foregroundStyle(ToolrollPalette.danger)
                                .accessibilityHidden(true)
                            Text(loadError)
                                .font(DesignTokens.typeCallout)
                                .foregroundStyle(ToolrollPalette.danger)
                                .fixedSize(horizontal: false, vertical: true)
                            Spacer()
                            Button("Retry") {
                                Task { await refreshChannel(selectedChannel) }
                            }
                            .disabled(isLoadingStatus || isSubmitting)
                            .buttonStyle(KitButtonStyle(.ghost, compact: true))
                        }
                        .padding(10)
                        .background(
                            ToolrollPalette.danger.opacity(0.08),
                            in: RoundedRectangle(cornerRadius: DesignTokens.radiusMd, style: .continuous)
                        )
                    }

                    if let feedbackMessage {
                        HStack(spacing: 8) {
                            Image(systemName: feedbackIsError ? "exclamationmark.triangle.fill" : "checkmark.circle.fill")
                                .font(DesignTokens.typeCallout)
                                .foregroundStyle(feedbackIsError ? ToolrollPalette.danger : ToolrollPalette.success)
                                .accessibilityHidden(true)
                            Text(feedbackMessage)
                                .font(DesignTokens.typeCallout)
                                .foregroundStyle(feedbackIsError ? ToolrollPalette.danger : ToolrollPalette.ink)
                                .fixedSize(horizontal: false, vertical: true)
                            Spacer()
                        }
                        .padding(10)
                        .background(
                            (feedbackIsError ? ToolrollPalette.danger : ToolrollPalette.success).opacity(0.08),
                            in: RoundedRectangle(cornerRadius: DesignTokens.radiusMd, style: .continuous)
                        )
                    }

                    if selectedChannel == .mobileWeb {
                        if let mobileURL {
                            mobileWebContent(mobileURL)
                        } else {
                            Text("To use Toolroll on your phone, connect to a workspace with an HTTPS address or choose a chat app above.")
                        }
                    } else if store.activeProfile.isDemo {
                        demoGuidanceCard
                    } else if !store.isLocalSession || store.client == nil {
                        Text("Sign in on the Mac running Toolroll to connect a chat app.")
                    } else if channelStatuses[selectedChannel] != nil {
                        messagingChannelWizard.disabled(isSubmitting || loadError != nil)
                    } else if loadError == nil {
                        ProgressView("Loading chat settings…")
                    }
                }
            }
            .frame(maxHeight: 430)
        }
        .padding(20)
        .frame(width: 610)
        .workspaceBackground()
        .task(id: selectedChannel) {
            guard store.isLocalSession else { return }
            let selected = selectedChannel
            await refreshChannel(selected)
            guard !Task.isCancelled else { return }
            focusedField = currentStatus.botConnected ? .password : .credential
            for channel in PhoneChannel.allCases where channel != selected && channelStatuses[channel] == nil {
                guard !Task.isCancelled else { return }
                await refreshChannel(channel)
            }
        }
        .onDisappear {
            submission?.cancel()
            channelStatuses.removeAll()
            wipeSecrets()
        }
    }

    private func wipeSecrets() {
        passwordInput = ""
        telegramBotToken = ""
        slackAppToken = ""
        slackBotToken = ""
        discordBotToken = ""
        teamsSecret = ""
    }

    private func channelTab(_ channel: PhoneChannel) -> some View {
        let selected = selectedChannel == channel
        let paired = channelStatuses[channel]?.isPaired == true
        return Button {
            guard !selected, !isSubmitting else { return }
            selectedChannel = channel
            feedbackMessage = nil
            loadError = nil
            copiedCode = false
            copiedURL = false
            passwordInput = ""
            isLoadingStatus = false
        } label: {
            HStack(spacing: 5) {
                Image(systemName: channel.symbolName)
                    .font(DesignTokens.typeFootnote)
                    .accessibilityHidden(true)
                Text(channel.title)
                    .font(DesignTokens.typeCallout.weight(selected ? .semibold : .regular))
                if paired {
                    StatusGlyph(tone: .finished, size: 12)
                }
            }
            .foregroundStyle(selected ? ToolrollPalette.ink : ToolrollPalette.muted)
            .padding(.horizontal, 10)
            .padding(.vertical, 6)
            .toolrollHoverSurface(cornerRadius: DesignTokens.radiusSm, isSelected: selected)
        }
        .buttonStyle(.plain)
        .disabled(isSubmitting)
        .accessibilityLabel(paired ? "\(channel.title), connected" : channel.title)
        .accessibilityAddTraits(selected ? .isSelected : [])
    }

    private var messagingChannelWizard: some View {
        let status = currentStatus
        return VStack(alignment: .leading, spacing: 14) {
            HStack(spacing: 8) {
                Text(selectedChannel.badge)
                    .font(.system(size: 11, weight: .medium))
                    .foregroundStyle(ToolrollPalette.muted)
                Spacer()
                if isLoadingStatus {
                    ProgressView()
                        .controlSize(.small)
                        .accessibilityLabel("Checking \(selectedChannel.title) status")
                } else {
                    Button("Refresh") {
                        Task { await refreshChannel(selectedChannel) }
                    }
                    .buttonStyle(.plain)
                    .font(DesignTokens.typeFootnote)
                    .foregroundStyle(ToolrollPalette.muted)
                }
            }

            if store.passwordSet == false {
                HStack(spacing: 10) {
                    Image(systemName: "lock.shield")
                        .font(DesignTokens.typeBody)
                        .foregroundStyle(ToolrollPalette.cautionText)
                        .accessibilityHidden(true)
                    Text("Set a Toolroll password to connect this chat app.")
                        .font(DesignTokens.typeCallout)
                    Spacer()
                    Button("Set password") {
                        dismiss()
                        ToolrollWindowCoordinator.shared.showMainWindow()
                        store.openSetPassword()
                    }
                    .buttonStyle(KitButtonStyle(.primary, compact: true))
                }
                .padding(12)
                .background(ToolrollPalette.raised, in: RoundedRectangle(cornerRadius: DesignTokens.radiusMd, style: .continuous))
            }

            if store.passwordSet != false {
                stepCard(
                    number: "1",
                    title: "Connect \(selectedChannel.title) bot",
                    done: status.botConnected,
                    doneSummary: status.workspaceLabel ?? "\(selectedChannel.title) connected on this Mac"
                ) {
                    connectBotBody
                }
                if status.botConnected {
                    stepCard(
                        number: "2",
                        title: "Connect your account",
                        done: status.isPaired,
                        doneSummary: "Approvals use \(store.activeProfile.account)"
                    ) {
                        if let code = status.pairingCode {
                            mintedCodeView(code: code)
                        } else {
                            Text("Pairing codes are valid for 10 minutes.")
                                .font(DesignTokens.typeCallout)
                                .foregroundStyle(ToolrollPalette.muted)
                            passwordEntryRow(buttonTitle: "Generate pairing code", action: mintCode)
                        }
                    }
                }
            }
            if status.isPaired {
                VStack(alignment: .leading, spacing: 8) {
                    HStack(spacing: 8) {
                        StatusGlyph(.done, animate: false)
                        Text(status.isLive ? "Ready to use" : "Paired")
                            .font(DesignTokens.typeHeadline)
                            .foregroundStyle(ToolrollPalette.ink)
                        Spacer()
                    }
                    Text(selectedChannel.testPromptHint)
                        .font(DesignTokens.typeCallout)
                        .foregroundStyle(ToolrollPalette.muted)

                    HairlineDivider()

                    DisclosureGroup("Disconnect this account") {
                        VStack(alignment: .leading, spacing: 8) {
                            Text("Disconnecting immediately disables existing approval buttons in this chat.")
                                .font(DesignTokens.typeFootnote)
                                .foregroundStyle(ToolrollPalette.muted)
                            passwordEntryRow(buttonTitle: "Disconnect \(selectedChannel.title)", action: unpairCurrentChannel)
                        }
                        .padding(.top, 6)
                    }
                    .font(DesignTokens.typeFootnote.weight(.medium))
                    .foregroundStyle(ToolrollPalette.muted)
                }
                .padding(12)
                .background(ToolrollPalette.raised, in: RoundedRectangle(cornerRadius: DesignTokens.radiusMd, style: .continuous))
            }
        }
    }

    @ViewBuilder
    private var connectBotBody: some View {
        switch selectedChannel {
        case .telegram:
            VStack(alignment: .leading, spacing: 9) {
                HStack(spacing: 8) {
                    Text("Message @BotFather with /newbot, copy the bot token, and paste it below.")
                        .font(.system(size: 11.5))
                        .foregroundStyle(ToolrollPalette.muted)
                        .fixedSize(horizontal: false, vertical: true)
                    Spacer()
                    Button("Open @BotFather ↗") {
                        if let url = URL(string: "https://t.me/BotFather") {
                            NSWorkspace.shared.open(url)
                        }
                    }
                    .buttonStyle(KitButtonStyle(.ghost, compact: true))
                }
                SecureField("Bot token (e.g. 123456:ABC-DEF…)", text: $telegramBotToken)
                    .focused($focusedField, equals: .credential)
                    .accessibilityLabel("Telegram bot token")
                    .toolrollField()
                    .font(DesignTokens.typeMono)
                passwordEntryRow(buttonTitle: "Connect Telegram bot", action: connectBot)
            }
        case .slack:
            VStack(alignment: .leading, spacing: 9) {
                HStack(spacing: 8) {
                    Text("Create a Slack app from Toolroll's manifest (Socket Mode — no public URL needed).")
                        .font(DesignTokens.typeCallout)
                        .foregroundStyle(ToolrollPalette.muted)
                        .fixedSize(horizontal: false, vertical: true)
                    Spacer()
                    Button("Slack Apps ↗") {
                        if let url = URL(string: "https://api.slack.com/apps") {
                            NSWorkspace.shared.open(url)
                        }
                    }
                    .buttonStyle(KitButtonStyle(.ghost, compact: true))
                }
                SecureField("App token (xapp-…)", text: $slackAppToken)
                    .focused($focusedField, equals: .credential)
                    .accessibilityLabel("Slack app token")
                    .toolrollField()
                    .font(DesignTokens.typeMono)
                SecureField("Bot token (xoxb-…)", text: $slackBotToken)
                    .accessibilityLabel("Slack bot token")
                    .toolrollField()
                    .font(DesignTokens.typeMono)
                passwordEntryRow(buttonTitle: "Connect Slack", action: connectBot)
            }
        case .discord:
            VStack(alignment: .leading, spacing: 9) {
                HStack(spacing: 8) {
                    Text("Create a Discord bot application and paste its bot token (outbound connection — no tunnel required).")
                        .font(DesignTokens.typeCallout)
                        .foregroundStyle(ToolrollPalette.muted)
                        .fixedSize(horizontal: false, vertical: true)
                    Spacer()
                    Button("Discord Portal ↗") {
                        if let url = URL(string: "https://discord.com/developers/applications") {
                            NSWorkspace.shared.open(url)
                        }
                    }
                    .buttonStyle(KitButtonStyle(.ghost, compact: true))
                }
                SecureField("Discord bot token", text: $discordBotToken)
                    .focused($focusedField, equals: .credential)
                    .accessibilityLabel("Discord bot token")
                    .toolrollField()
                    .font(DesignTokens.typeMono)
                passwordEntryRow(buttonTitle: "Connect Discord", action: connectBot)
            }
        case .teams:
            VStack(alignment: .leading, spacing: 9) {
                HStack(spacing: 8) {
                    Text("Create a single-tenant Azure Bot with Teams enabled and paste its app credentials.")
                        .font(DesignTokens.typeCallout)
                        .foregroundStyle(ToolrollPalette.muted)
                        .fixedSize(horizontal: false, vertical: true)
                    Spacer()
                    Button("Azure Portal ↗") {
                        if let url = URL(string: "https://portal.azure.com") {
                            NSWorkspace.shared.open(url)
                        }
                    }
                    .buttonStyle(KitButtonStyle(.ghost, compact: true))
                }
                TextField("App (client) ID", text: $teamsAppId)
                    .focused($focusedField, equals: .credential)
                    .accessibilityLabel("Teams app ID")
                    .toolrollField()
                    .font(DesignTokens.typeMono)
                TextField("Directory (tenant) ID", text: $teamsTenant)
                    .accessibilityLabel("Teams directory tenant ID")
                    .toolrollField()
                    .font(DesignTokens.typeMono)
                SecureField("Client secret", text: $teamsSecret)
                    .accessibilityLabel("Teams client secret")
                    .toolrollField()
                    .font(DesignTokens.typeMono)
                passwordEntryRow(buttonTitle: "Connect Teams", action: connectBot)
            }
        case .mobileWeb:
            EmptyView()
        }
    }

    private func mintedCodeView(code: String) -> some View {
        VStack(alignment: .leading, spacing: 10) {
            Text("Send this message to your \(selectedChannel.title) bot within 10 minutes.")
                .font(DesignTokens.typeCallout)
                .foregroundStyle(ToolrollPalette.muted)

            HStack(spacing: 10) {
                Text(code)
                    .font(.system(size: 15, weight: .bold, design: .monospaced))
                    .foregroundStyle(ToolrollPalette.ink)
                    .textSelection(.enabled)
                Spacer()
                Button(copiedCode ? "Copied" : "Copy code") {
                    NSPasteboard.general.clearContents()
                    copiedCode = NSPasteboard.general.setString(code, forType: .string)
                }
                .buttonStyle(KitButtonStyle(.primary, compact: true))
                .accessibilityLabel(copiedCode ? "Pairing code copied" : "Copy pairing code")
            }
            .padding(.horizontal, 12)
            .padding(.vertical, 10)
            .background(ToolrollPalette.field, in: RoundedRectangle(cornerRadius: DesignTokens.radiusMd, style: .continuous))

            HStack(spacing: 8) {
                ProgressView()
                    .controlSize(.small)
                    .accessibilityLabel("Waiting for your message on \(selectedChannel.title)")
                Text("Waiting for your message on \(selectedChannel.title)…")
                    .font(DesignTokens.typeFootnote)
                    .foregroundStyle(ToolrollPalette.muted)
                Spacer()
                Button("Check now") {
                    Task { await refreshChannel(selectedChannel) }
                }
                .buttonStyle(KitButtonStyle(.ghost, compact: true))
            }
        }
        .task(id: selectedChannel.rawValue + code) {
            let channel = selectedChannel
            copiedCode = false
            let end = expiry[channel] ?? ContinuousClock.now.advanced(by: Self.codeLifetime)
            expiry[channel] = end
            while ContinuousClock.now < end {
                do { try await Task.sleep(for: .seconds(3)) } catch { return }
                guard !Task.isCancelled, channel == selectedChannel, currentStatus.pairingCode == code else { return }
                await refreshChannel(channel)
                if currentStatus.isPaired || currentStatus.pairingCode != code { return }
            }
            guard !Task.isCancelled, channel == selectedChannel, currentStatus.pairingCode == code else { return }
            expiry[channel] = nil
            channelStatuses[channel] = nil
            loadError = "This code expired. Reload to get another."
        }
    }

    private var missingCredentials: Bool {
        guard !currentStatus.botConnected else { return false }
        let required: [String] = switch selectedChannel {
        case .telegram: [telegramBotToken]
        case .slack: [slackAppToken, slackBotToken]
        case .discord: [discordBotToken]
        case .teams: [teamsAppId, teamsTenant, teamsSecret]
        case .mobileWeb: []
        }
        return required.contains { $0.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }
    }

    private func passwordEntryRow(buttonTitle: String, action: @escaping (String) async -> Void) -> some View {
        HStack(spacing: 8) {
            SecureField("Toolroll password", text: $passwordInput)
                .focused($focusedField, equals: .password)
                .toolrollField()
                .onSubmit { submit(buttonTitle, action: action) }
            if store.isTouchIDEnabled {
                Button {
                    submit(buttonTitle, touchID: true, action: action)
                } label: {
                    Image(systemName: store.touchIDSystemImage)
                        .font(DesignTokens.typeBody)
                        .accessibilityHidden(true)
                }
                .buttonStyle(KitButtonStyle(.ghost, compact: true))
                .disabled(isLoadingStatus || missingCredentials)
                .accessibilityLabel("\(buttonTitle) with \(store.touchIDLabel)")
                .help("Confirm with \(store.touchIDLabel)")
            }
            Button(isSubmitting ? "Working…" : buttonTitle) { submit(buttonTitle, action: action) }
                .buttonStyle(KitButtonStyle(.primary, compact: true))
                .disabled(passwordInput.isEmpty || isLoadingStatus || missingCredentials)
        }
    }

    private func submit(_ reason: String, touchID: Bool = false, action: @escaping (String) async -> Void) {
        guard !isSubmitting, !isLoadingStatus, !missingCredentials, touchID || !passwordInput.isEmpty,
              let client = store.client, store.isLocalSession else { return }
        let typed = passwordInput, channel = selectedChannel
        passwordInput = ""
        isSubmitting = true
        feedbackMessage = nil
        submission = Task {
            defer { isSubmitting = false }
            guard !Task.isCancelled, store.client === client else { return }
            let password = if touchID { await store.unlockPasswordWithTouchID(reason: reason) } else { Optional(typed) }
            guard let password, !Task.isCancelled, store.client === client, channel == selectedChannel else { return }
            await action(password)
        }
    }

    private func stepCard<Content: View>(
        number: String,
        title: String,
        done: Bool,
        doneSummary: String,
        @ViewBuilder content: () -> Content
    ) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack(spacing: 8) {
                if done {
                    Image(systemName: "checkmark.circle.fill")
                        .font(.system(size: 15))
                        .foregroundStyle(ToolrollPalette.success)
                } else {
                    Text(number)
                        .font(.system(size: 10.5, weight: .bold, design: .monospaced))
                        .foregroundStyle(ToolrollPalette.inverseInk)
                        .frame(width: 18, height: 18)
                        .background(ToolrollPalette.ink, in: Circle())
                }
                Text(title)
                    .font(.system(size: 12.5, weight: .semibold))
                    .foregroundStyle(ToolrollPalette.ink)
                if done {
                    Text("· \(doneSummary)")
                        .font(.system(size: 11))
                        .foregroundStyle(ToolrollPalette.muted)
                        .lineLimit(1)
                }
                Spacer()
            }
            if !done {
                content()
                    .padding(.leading, 26)
            }
        }
        .padding(12)
        .background(ToolrollPalette.raised, in: RoundedRectangle(cornerRadius: 8))
    }

    private var demoGuidanceCard: some View {
        VStack(alignment: .leading, spacing: 10) {
            Text("Start Toolroll on this Mac to connect \(selectedChannel.title).")
                .font(.callout)
            Button("Start Toolroll") {
                Task {
                    await store.startLocalEngine()
                }
            }
            .buttonStyle(KitButtonStyle(.primary, compact: true))
        }
        .padding(14)
        .background(ToolrollPalette.raised, in: RoundedRectangle(cornerRadius: 8))
    }

    private func mobileWebContent(_ pairURLString: String) -> some View {
        VStack(alignment: .leading, spacing: 14) {
            HStack(alignment: .top, spacing: 20) {
                VStack(spacing: 8) {
                    if let qrImage = Self.makeQRCode(from: pairURLString) {
                        Image(nsImage: qrImage)
                            .interpolation(.none)
                            .resizable()
                            .scaledToFit()
                            .frame(width: 164, height: 164)
                            .padding(10)
                            .background(Color.white, in: RoundedRectangle(cornerRadius: DesignTokens.radiusCard, style: .continuous))
                            .accessibilityLabel("QR code for \(pairURLString)")
                    }
                    Text("Scan with iPhone or Android camera")
                        .font(DesignTokens.typeFootnote)
                        .foregroundStyle(ToolrollPalette.muted)
                }

                VStack(alignment: .leading, spacing: 12) {
                    stepItem(number: "1", title: "Sign in", detail: "Open this workspace on your phone and sign in.")
                    stepItem(number: "2", title: "Add to Home Screen", detail: "In Safari, tap Share, then Add to Home Screen.")
                    stepItem(number: "3", title: "Enable alerts", detail: "In Chat apps and alerts, choose “Get alerts on this device”.")
                }
            }

            HStack(spacing: 8) {
                Text(pairURLString)
                    .font(DesignTokens.typeMono)
                    .foregroundStyle(ToolrollPalette.ink)
                    .lineLimit(1)
                    .truncationMode(.middle)
                    .textSelection(.enabled)
                Spacer()
                Button(copiedURL ? "Copied" : "Copy URL") {
                    NSPasteboard.general.clearContents()
                    copiedURL = NSPasteboard.general.setString(pairURLString, forType: .string)
                }
                .buttonStyle(KitButtonStyle(.ghost, compact: true))
                .accessibilityLabel(copiedURL ? "URL copied" : "Copy workspace URL")
            }
            .padding(.horizontal, 10)
            .padding(.vertical, 8)
            .background(ToolrollPalette.raised, in: RoundedRectangle(cornerRadius: DesignTokens.radiusSm, style: .continuous))
        }
    }

    private func stepItem(number: String, title: String, detail: String) -> some View {
        HStack(alignment: .top, spacing: 9) {
            Text(number)
                .font(.system(size: 10.5, weight: .bold, design: .monospaced))
                .foregroundStyle(ToolrollPalette.inverseInk)
                .frame(width: 18, height: 18)
                .background(ToolrollPalette.ink, in: Circle())
            VStack(alignment: .leading, spacing: 2) {
                Text(title)
                    .font(.system(size: 12, weight: .semibold))
                    .foregroundStyle(ToolrollPalette.ink)
                Text(detail)
                    .font(.system(size: 11))
                    .foregroundStyle(ToolrollPalette.muted)
                    .fixedSize(horizontal: false, vertical: true)
            }
        }
    }

    private func refreshChannel(_ channel: PhoneChannel) async {
        guard !Task.isCancelled, store.isLocalSession, channel != .mobileWeb, let client = store.client else { return }
        let visible = selectedChannel == channel
        if visible {
            guard !isLoadingStatus, !isSubmitting else { return }
            isLoadingStatus = true
        }
        defer { if visible && !Task.isCancelled && selectedChannel == channel { isLoadingStatus = false } }
        do {
            let status = try await client.fetchPhoneChannelStatus(channel: channel)
            guard !Task.isCancelled, store.client === client, visible == (selectedChannel == channel) else { return }
            if visible { loadError = status.problem }
            let previousCode = channelStatuses[channel]?.pairingCode
            if status.botConnected && !status.isPaired && status.pairingCode == nil, let previousCode {
                channelStatuses[channel] = PhoneChannelStatus(
                    channel: status.channel,
                    botConnected: status.botConnected,
                    isPaired: status.isPaired,
                    isLive: status.isLive,
                    workspaceLabel: status.workspaceLabel,
                    pairingCode: previousCode,
                    problem: status.problem
                )
            } else {
                channelStatuses[channel] = status
            }
            if visible && status.isPaired && previousCode != nil {
                expiry[channel] = nil
                feedbackIsError = false
                feedbackMessage = "\(channel.title) connected."
            }
        } catch {
            guard visible, !Task.isCancelled, store.client === client, channel == selectedChannel else { return }
            loadError = error.localizedDescription
        }
    }

    private func connectBot(_ password: String) async {
        guard let client = store.client else { return }
        let channel = selectedChannel
        func clean(_ text: String) -> String { text.trimmingCharacters(in: .whitespacesAndNewlines) }
        do {
            let status: PhoneChannelStatus
            switch channel {
            case .telegram:
                status = try await client.saveTelegramBotToken(token: clean(telegramBotToken), password: password)
            case .slack:
                status = try await client.connectSlackApp(appToken: clean(slackAppToken), botToken: clean(slackBotToken), password: password)
            case .discord:
                status = try await client.connectDiscordBot(botToken: clean(discordBotToken), password: password)
            case .teams:
                status = try await client.connectTeamsApp(appId: clean(teamsAppId), tenant: clean(teamsTenant),
                                                         secret: clean(teamsSecret), password: password)
            case .mobileWeb:
                return
            }
            guard !Task.isCancelled, store.client === client, channel == selectedChannel else { return }
            channelStatuses[channel] = status
            if status.botConnected {
                switch channel {
                case .telegram: telegramBotToken = ""
                case .slack: slackAppToken = ""; slackBotToken = ""
                case .discord: discordBotToken = ""
                case .teams: teamsSecret = ""
                case .mobileWeb: break
                }
                focusedField = .password
            } else {
                feedbackIsError = true
                feedbackMessage = status.problem ?? "Couldn’t connect the bot. Check your details."
            }
        } catch {
            guard !Task.isCancelled, store.client === client else { return }
            feedbackIsError = true
            feedbackMessage = error.localizedDescription
        }
    }

    private func mintCode(_ password: String) async {
        guard let client = store.client else { return }
        do {
            let status = try await client.mintPhonePairingCode(channel: selectedChannel, password: password)
            guard !Task.isCancelled, store.client === client else { return }
            channelStatuses[selectedChannel] = status
            if status.pairingCode != nil {
                expiry[selectedChannel] = ContinuousClock.now.advanced(by: Self.codeLifetime)
            } else if !status.isPaired {
                feedbackIsError = true
                feedbackMessage = status.problem ?? "No code received. Try again."
            }
        } catch {
            guard !Task.isCancelled, store.client === client else { return }
            feedbackIsError = true
            feedbackMessage = error.localizedDescription
        }
    }

    private func unpairCurrentChannel(_ password: String) async {
        guard let client = store.client else { return }
        do {
            let status = try await client.unpairPhoneChannel(channel: selectedChannel, password: password)
            guard !Task.isCancelled, store.client === client else { return }
            channelStatuses[selectedChannel] = status
            expiry[selectedChannel] = nil
            feedbackIsError = status.isPaired
            feedbackMessage = status.isPaired ? "Still paired. Try again." : "Disconnected \(selectedChannel.title)."
        } catch {
            guard !Task.isCancelled, store.client === client else { return }
            feedbackIsError = true
            feedbackMessage = error.localizedDescription
        }
    }

    private static func makeQRCode(from string: String) -> NSImage? {
        let context = CIContext()
        let filter = CIFilter.qrCodeGenerator()
        filter.message = Data(string.utf8)
        filter.correctionLevel = "M"
        guard let output = filter.outputImage else { return nil }
        let scaled = output.transformed(by: CGAffineTransform(scaleX: 8, y: 8))
        guard let cg = context.createCGImage(scaled, from: scaled.extent) else { return nil }
        return NSImage(cgImage: cg, size: NSSize(width: cg.width, height: cg.height))
    }
}
