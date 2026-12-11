import SwiftUI
import ToolrollCompanionCore

/// Settings, approvals first: Paired Mac → Passkey approvals → Security and details → Appearance → Remove.
struct SettingsView: View {
    @Bindable var appState: CompanionAppState
    @Environment(\.dismiss) private var dismiss
    @Environment(\.toolrollAppearance) private var appearance
    @State private var confirmUnpair = false
    @State private var removing = false
    @State private var showScanner = false
    @State private var showUpdates = false

    var body: some View {
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: 8) {
                    if appState.isDemoMode {
                        section("Demo") {
                            VStack(spacing: 0) {
                                Text("You're looking at sample work. Nothing leaves this \(CompanionDeviceName.current).")
                                    .font(.subheadline)
                                    .foregroundStyle(ToolrollTheme.muted)
                                    .frame(maxWidth: .infinity, alignment: .leading)
                                    .padding(16)
                                divider
                                Button {
                                    appState.exitDemoMode()
                                    dismiss()
                                } label: {
                                    HStack {
                                        Text("Exit demo").font(.system(size: 15, weight: .medium)).foregroundStyle(ToolrollTheme.ink)
                                        Spacer()
                                        Image(systemName: "rectangle.portrait.and.arrow.right").font(.footnote).foregroundStyle(ToolrollTheme.muted)
                                    }
                                    .padding(16)
                                    .contentShape(Rectangle())
                                }
                                .buttonStyle(.plain)
                            }
                        }
                    } else if appState.pairedRecord != nil {
                        // Every paired Mac: tap one to show it, remove one, or pair another.
                        section(appState.macs.count > 1 ? "Macs" : "Paired Mac") {
                            VStack(spacing: 0) {
                                MacsSettingsRows(
                                    appState: appState, activeStatus: statusText, activeStatusColor: statusColor,
                                    onSwitched: { dismiss() }, onPairAnother: { showScanner = true }
                                )
                                if appState.supportsUpdates || appState.lastUpdateStatus != nil {
                                    divider
                                    Button {
                                        showUpdates = true
                                    } label: {
                                        HStack(spacing: 12) {
                                            Image(systemName: "arrow.down.circle")
                                                .font(.body.weight(.medium))
                                                .frame(width: 24)
                                                .foregroundStyle(updateRowAccent)
                                            Text("Toolroll updates")
                                                .font(.system(size: 15, weight: .medium))
                                                .foregroundStyle(ToolrollTheme.ink)
                                            Spacer(minLength: 8)
                                            if let summary = updateRowSummary {
                                                Text(summary)
                                                    .font(.footnote.weight(updateRowNeedsYou ? .semibold : .regular))
                                                    .foregroundStyle(updateRowNeedsYou ? appearance.signalText : updateRowAccent)
                                                    .lineLimit(1)
                                            }
                                            Image(systemName: "chevron.right")
                                                .font(.footnote.weight(.semibold))
                                                .foregroundStyle(ToolrollTheme.subtle)
                                        }
                                        .padding(.horizontal, 16)
                                        .padding(.vertical, 14)
                                        .contentShape(Rectangle())
                                    }
                                    .buttonStyle(.plain)
                                }
                            }
                        }
                    }

                    if appState.isDemoMode || appState.pairedRecord != nil {
                        passkeySection
                        Text("Shipping, landing, protected work and exceptions always ask for your passkey.")
                            .font(.footnote)
                            .foregroundStyle(ToolrollTheme.muted)
                            .padding(.horizontal, 6)
                            .padding(.top, 2)
                    }

                    if appState.pairedRecord != nil, !appState.isDemoMode { SystemSurfacesSettingsSection() }

                    section("Security and details") {
                        VStack(spacing: 0) {
                            NavigationLink {
                                ScrollView { HowItsSecured().padding(20) }
                                    .background(ToolrollTheme.paper.ignoresSafeArea())
                                    .navigationTitle("How it's secured")
                                    .navigationBarTitleDisplayMode(.inline)
                            } label: {
                                linkRow("How it's secured")
                            }
                            if let record = appState.pairedRecord, !appState.isDemoMode {
                                divider
                                NavigationLink {
                                    deviceDetails(record)
                                } label: {
                                    linkRow("Device details")
                                }
                            }
                        }
                        .buttonStyle(.plain)
                    }

                    section("Appearance") {
                        VStack(spacing: 0) {
                            HStack {
                                Text("Theme").font(.system(size: 15)).foregroundStyle(ToolrollTheme.ink)
                                Spacer(minLength: 12)
                                HStack(spacing: 0) {
                                    ForEach(AppearanceScheme.allCases) { item in
                                        let selected = appearance.scheme == item
                                        Button {
                                            withAnimation(.easeOut(duration: 0.16)) { appearance.scheme = item }
                                        } label: {
                                            Text(item.title)
                                                .font(.footnote.weight(selected ? .semibold : .medium))
                                                .foregroundStyle(selected ? ToolrollTheme.ink : ToolrollTheme.body)
                                                .padding(.horizontal, 12)
                                                .frame(minHeight: 32)
                                                .background {
                                                    if selected { RoundedRectangle(cornerRadius: 8, style: .continuous).fill(ToolrollTheme.surface) }
                                                }
                                                .contentShape(Rectangle())
                                        }
                                        .buttonStyle(.plain)
                                        .accessibilityAddTraits(selected ? .isSelected : [])
                                    }
                                }
                                .padding(3)
                                .background(ToolrollTheme.raised, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
                            }
                            .padding(.horizontal, 16)
                            .padding(.vertical, 12)

                            divider

                            VStack(alignment: .leading, spacing: 10) {
                                HStack {
                                    Text("Accent").font(.system(size: 15)).foregroundStyle(ToolrollTheme.ink)
                                    Spacer(minLength: 8)
                                    Text(appearance.accentLabel)
                                        .font(.footnote)
                                        .foregroundStyle(ToolrollTheme.muted)
                                }
                                HStack(spacing: 10) {
                                    ForEach(SignalAccent.presets) { preset in
                                        let selected = appearance.accentHex == preset.hex
                                        let swatch: Color = {
                                            if SignalAccent.isDefaultInk(preset.hex) { return ToolrollTheme.ink }
                                            if let rgb = SignalAccent.parseRGB(preset.hex) { return Color(red: rgb.r, green: rgb.g, blue: rgb.b) }
                                            return ToolrollTheme.ink
                                        }()
                                        Button {
                                            withAnimation(.easeOut(duration: 0.16)) { appearance.accentHex = preset.hex }
                                        } label: {
                                            ZStack {
                                                Circle()
                                                    .fill(swatch)
                                                    .frame(width: 28, height: 28)
                                                if selected {
                                                    Image(systemName: "checkmark")
                                                        .font(.caption2.weight(.bold))
                                                        .foregroundStyle(SignalAccent.isDefaultInk(preset.hex) ? ToolrollTheme.onInk : .white)
                                                }
                                            }
                                            .frame(width: 36, height: 36)
                                            .overlay {
                                                if selected {
                                                    Circle().strokeBorder(swatch, lineWidth: 2)
                                                }
                                            }
                                            .contentShape(Circle())
                                        }
                                        .buttonStyle(.plain)
                                        .accessibilityLabel(preset.name)
                                        .accessibilityAddTraits(selected ? .isSelected : [])
                                    }
                                    Spacer(minLength: 4)
                                    ColorPicker("Custom accent", selection: Binding(
                                        get: { appearance.swatchColor },
                                        set: { chosen in
                                            if let hex = ToolrollAppearance.hexString(from: chosen) {
                                                appearance.accentHex = hex
                                            }
                                        }
                                    ), supportsOpacity: false)
                                    .labelsHidden()
                                    .accessibilityLabel("Pick custom accent color")
                                }
                            }
                            .padding(.horizontal, 16)
                            .padding(.vertical, 12)

                            divider

                            HStack(alignment: .center, spacing: 12) {
                                VStack(alignment: .leading, spacing: 2) {
                                    Text("Swipe to decide")
                                        .font(.system(size: 15))
                                        .foregroundStyle(ToolrollTheme.ink)
                                    Text("Review decisions and Roadmap Inbox as a deck on this \(CompanionDeviceName.current).")
                                        .font(.footnote)
                                        .foregroundStyle(ToolrollTheme.muted)
                                }
                                Spacer(minLength: 8)
                                Toggle(
                                    "Swipe to decide",
                                    isOn: Binding(
                                        get: { appearance.swipeToDecide },
                                        set: { appearance.swipeToDecide = $0 }
                                    )
                                )
                                .labelsHidden()
                                .tint(appearance.toggleTint)
                                .accessibilityLabel("Swipe to decide")
                                .accessibilityIdentifier("appearance.swipeToDecide")
                            }
                            .padding(.horizontal, 16)
                            .padding(.vertical, 12)
                            .sensoryFeedback(.selection, trigger: appearance.swipeToDecide)
                        }
                    }

                    if !appState.isDemoMode && appState.pairedRecord != nil {
                        Button(role: .destructive) {
                            confirmUnpair = true
                        } label: {
                            HStack(spacing: 8) {
                                Text(removeTitle)
                                    .font(.system(size: 15, weight: .medium))
                                    .foregroundStyle(ToolrollTheme.danger)
                                if removing { ProgressView().accessibilityLabel("Removing") }
                            }
                            .frame(maxWidth: .infinity, minHeight: 52)
                            .contentShape(Rectangle())
                        }
                        .buttonStyle(.plain)
                        .disabled(removing)
                        .card()
                        .padding(.top, 26)
                        Text(appState.isTerminal
                            ? "Removes the pairing and its keys from this \(CompanionDeviceName.current). Your Mac already removed it."
                            : appState.macs.count > 1
                                ? "Removes \(appState.workspaceLabel)'s keys from this \(CompanionDeviceName.current) and asks it to forget this \(CompanionDeviceName.current). Your other Macs stay paired."
                                : "Removes the keys from this \(CompanionDeviceName.current) and asks your Mac to forget it.")
                            .font(.footnote)
                            .foregroundStyle(ToolrollTheme.muted)
                            .padding(.horizontal, 6)
                    }
                }
                .padding(.horizontal, 16)
                .padding(.bottom, 40)
            }
            .background(ToolrollTheme.paper.ignoresSafeArea())
            .navigationTitle("Settings")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .confirmationAction) {
                    Button("Done") { dismiss() }
                        .fontWeight(.semibold)
                        .buttonStyle(.borderedProminent)
                        .tint(appearance.signal)
                        .foregroundStyle(appearance.onSignal)
                }
            }
            .sensoryFeedback(.selection, trigger: appearance.scheme)
            .sensoryFeedback(.selection, trigger: appearance.accentHex)
            .task {
                await appState.refreshPasskeyStatus()
                await appState.refreshUpdateStatus(quiet: true)
            }
            .sheet(isPresented: $showScanner) {
                PairingScannerSheet(deviceName: $appState.deviceName) { payload in
                    showScanner = false
                    appState.startPairing(payload: payload)
                }
            }
            .sheet(isPresented: $showUpdates) {
                if let mac = appState.activeMacID {
                    UpdateSheet(appState: appState, targetMacID: mac)
                }
            }
            .onChange(of: showScanner) { _, shown in appState.presentingSystemUI = shown }
            .confirmationDialog(appState.macs.count > 1 ? "Remove \(appState.workspaceLabel)?" : "Remove this \(CompanionDeviceName.current)?", isPresented: $confirmUnpair, titleVisibility: .visible) {
                Button("Remove", role: .destructive) {
                    removing = true
                    Task {
                        await appState.unpairThisPhone()
                        removing = false
                        dismiss()
                    }
                }
            } message: {
                Text(appState.macs.count > 1
                    ? "You'll need to pair again to see that Mac's work on this \(CompanionDeviceName.current). Your other Macs stay paired."
                    : "You'll need to pair again to see your work on this \(CompanionDeviceName.current).")
            }
        }
    }

    private var removeTitle: String {
        if appState.isTerminal { return "Remove from this \(CompanionDeviceName.current)…" }
        return appState.macs.count > 1 ? "Remove \(appState.workspaceLabel)…" : "Remove this \(CompanionDeviceName.current)…"
    }

    // MARK: Passkey approvals

    private var registered: Bool { appState.isDemoMode || appState.passkeyStatus?.registered == true }
    private var macWindow: Int? { appState.passkeyStatus?.windowMinutes }

    @State private var policyProblem: String?

    private var passkeySection: some View {
        section("Passkey approvals") {
            VStack(spacing: 0) {
                TimelineView(.periodic(from: .now, by: 30)) { context in
                    unlockRow(now: context.date)
                }
                divider
                if let policy = appState.passkeyStatus?.policy, !appState.isDemoMode {
                    // This iPhone's own setting (kept on the Mac): asking less often asks for the passkey once.
                    HStack(spacing: 12) {
                        labelStack("Approvals", policy.source == "phone" ? "Kept on your Mac for this \(CompanionDeviceName.current)" : "Your Mac's setting until you choose one")
                        Spacer(minLength: 8)
                        Picker("Approvals", selection: Binding(
                            get: { policy.minutes },
                            set: { chosen in Task { policyProblem = await appState.setApprovalPolicy(minutes: chosen) } }
                        )) {
                            ForEach(PhoneApprovalPolicy.choices, id: \.self) { minutes in
                                Text(PhoneApprovalPolicy.words(minutes)).tag(minutes)
                            }
                        }
                        .pickerStyle(.menu)
                        .tint(ToolrollTheme.ink)
                        .accessibilityLabel("Approvals: \(policy.words)")
                    }
                    .padding(.horizontal, 16)
                    .padding(.vertical, 10)
                    if let policyProblem {
                        Text(policyProblem).font(.footnote).foregroundStyle(ToolrollTheme.danger)
                            .frame(maxWidth: .infinity, alignment: .leading)
                            .padding(.horizontal, 16).padding(.bottom, 10)
                    }
                } else {
                    HStack(spacing: 12) {
                        labelStack("Passkey prompt", "Set on your Mac in Settings → Phone")
                        Spacer(minLength: 8)
                        Text(windowText).font(.system(size: 15)).foregroundStyle(ToolrollTheme.body)
                    }
                    .padding(.horizontal, 16)
                    .padding(.vertical, 14)
                    .accessibilityElement(children: .combine)
                }
                divider
                Toggle(isOn: $appState.unlockOnOpen) {
                    labelStack("Unlock approvals when I open Toolroll", "One \(DeviceUnlockName.current) when you open the app covers routine approvals")
                }
                .tint(appearance.toggleTint)
                .padding(.horizontal, 16)
                .padding(.vertical, 14)
                if appState.unlockOnOpen, let macWindow, macWindow > 0 {
                    divider
                    HStack(spacing: 12) {
                        labelStack("Unlock lasts", "Up to \(AppLockPolicy.durationWords(macWindow)), the most your Mac allows")
                        Spacer(minLength: 8)
                        Picker("Unlock lasts", selection: Binding(
                            get: { AppLockPolicy.minutes(chosen: appState.unlockMinutes, macWindow: macWindow) },
                            set: { appState.unlockMinutes = $0 }
                        )) {
                            ForEach(AppLockPolicy.lengths(macWindow: macWindow), id: \.self) { minutes in
                                Text(AppLockPolicy.durationWords(minutes)).tag(minutes)
                            }
                        }
                        .pickerStyle(.menu)
                        .tint(ToolrollTheme.ink)
                    }
                    .padding(.horizontal, 16)
                    .padding(.vertical, 10)
                }
                divider
                Toggle(isOn: $appState.alwaysAsk) {
                    labelStack("Always ask on this \(CompanionDeviceName.current)", "\(DeviceUnlockName.current) for every approval, whatever the Mac allows")
                }
                .tint(appearance.toggleTint)
                .padding(.horizontal, 16)
                .padding(.vertical, 14)
                divider
                passkeyRows
                if !appState.isDemoMode {
                    divider
                    Button {
                        Task { _ = await appState.enrollPasskey() }
                    } label: {
                        HStack {
                            Text(registered ? "Add another passkey" : "Set up passkey")
                                .font(.system(size: 15, weight: .medium))
                                .foregroundStyle(appState.canRunActions ? ToolrollTheme.ink : ToolrollTheme.subtle)
                            Spacer()
                            if appState.actionInFlight { ProgressView() }
                        }
                        .padding(.horizontal, 16)
                        .padding(.vertical, 14)
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .disabled(!appState.canRunActions || appState.actionInFlight)
                }
                if let message = appState.passkeyMessage {
                    divider
                    Text(message.text)
                        .font(.footnote)
                        .foregroundStyle(message.isError ? ToolrollTheme.danger : ToolrollTheme.success)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .padding(16)
                }
            }
        }
    }

    @ViewBuilder
    private func unlockRow(now: Date) -> some View {
        if let until = appState.approvalsUnlockedUntil(now: now) {
            HStack(spacing: 12) {
                Image(systemName: "lock.open").font(.body).foregroundStyle(ToolrollTheme.ink).accessibilityHidden(true)
                VStack(alignment: .leading, spacing: 2) {
                    Text("Approvals unlocked").font(.system(size: 15, weight: .medium)).foregroundStyle(ToolrollTheme.ink)
                    (Text("until ") + Text(until.formatted(date: .omitted, time: .shortened)).font(.footnote.monospaced()) + Text(" on this \(CompanionDeviceName.current)"))
                        .font(.footnote)
                        .foregroundStyle(ToolrollTheme.muted)
                }
                Spacer(minLength: 8)
                Button("Lock now") { Task { _ = await appState.lockPasskeyApprovals() } }
                    .buttonStyle(PillButtonStyle(filled: true))
                    .disabled(appState.actionInFlight)
            }
            .padding(.horizontal, 16)
            .padding(.vertical, 14)
        } else {
            HStack(spacing: 12) {
                Image(systemName: "lock").font(.body).foregroundStyle(ToolrollTheme.ink).accessibilityHidden(true)
                labelStack(registered ? "Approvals locked" : "No passkey yet", lockedDetail)
                Spacer(minLength: 0)
            }
            .padding(.horizontal, 16)
            .padding(.vertical, 14)
            .accessibilityElement(children: .combine)
        }
    }

    private var lockedDetail: String {
        if !registered {
            return appState.passkeyStatus?.enrollmentOpen == true
                ? "Your Mac is ready: set up a passkey below."
                : "On your Mac, open Settings → Phone → Passkey approvals → Set up."
        }
        if appState.isOffline { return "Approvals are paused until your Mac is back." }
        if appState.alwaysAsk { return "Each approval asks for your passkey (Always ask is on)." }
        if macWindow == 0 {
            return appState.passkeyStatus?.policy?.source == "phone"
                ? "Each approval asks for your passkey."
                : "Each approval asks for your passkey (set on your Mac)."
        }
        return "The next approval asks for your passkey."
    }

    @ViewBuilder
    private var passkeyRows: some View {
        if let list = appState.passkeyStatus?.passkeys, !list.isEmpty {
            ForEach(Array(list.enumerated()), id: \.offset) { index, key in
                if index > 0 { divider }
                HStack(spacing: 12) {
                    labelStack(key.label, addedText(key.createdAt))
                    Spacer(minLength: 8)
                    Text("Active").font(.subheadline).foregroundStyle(ToolrollTheme.success)
                }
                .padding(.horizontal, 16)
                .padding(.vertical, 14)
                .accessibilityElement(children: .combine)
            }
        } else {
            HStack(spacing: 12) {
                labelStack("Passkeys", passkeyCountText)
                Spacer(minLength: 8)
                Text(registered ? "Active" : (appState.passkeyStatus == nil ? "" : "Not set up"))
                    .font(.subheadline)
                    .foregroundStyle(registered ? ToolrollTheme.success : ToolrollTheme.muted)
            }
            .padding(.horizontal, 16)
            .padding(.vertical, 14)
            .accessibilityElement(children: .combine)
        }
    }

    private func addedText(_ iso: String?) -> String {
        guard let date = RelativeTime.date(iso) else { return "iCloud Keychain" }
        return "Added \(date.formatted(.dateTime.month(.abbreviated).day())) · iCloud Keychain"
    }

    private var passkeyCountText: String {
        guard let status = appState.passkeyStatus else { return appState.isOffline ? "Unavailable offline" : "Checking…" }
        if status.count == 0 { return "None on your account yet" }
        return status.count == 1 ? "1 on your account" : "\(status.count) on your account"
    }

    private var windowText: String {
        guard let mins = macWindow else { return appState.isOffline ? "—" : "Checking…" }
        switch mins {
        case 0: return "Every approval"
        case 60: return "Once per hour"
        case 480: return "Once every 8 hours"
        default: return "Once per \(mins) min"
        }
    }

    // MARK: Bits

    private var divider: some View {
        Divider().overlay(ToolrollTheme.hairline)
    }

    private func labelStack(_ title: String, _ detail: String) -> some View {
        VStack(alignment: .leading, spacing: 2) {
            Text(title).font(.system(size: 15)).foregroundStyle(ToolrollTheme.ink)
            Text(detail).font(.footnote).foregroundStyle(ToolrollTheme.muted).fixedSize(horizontal: false, vertical: true)
        }
    }

    private func linkRow(_ title: String) -> some View {
        HStack {
            Text(title).font(.system(size: 15)).foregroundStyle(ToolrollTheme.ink)
            Spacer()
            Image(systemName: "chevron.right").font(.footnote.weight(.semibold)).foregroundStyle(ToolrollTheme.ink).accessibilityHidden(true)
        }
        .padding(.horizontal, 16)
        .padding(.vertical, 14)
        .contentShape(Rectangle())
    }

    private func section<Content: View>(_ title: String, @ViewBuilder content: () -> Content) -> some View {
        VStack(alignment: .leading, spacing: 6) {
            SectionLabel(title)
                .padding(.horizontal, 4)
                .padding(.top, 12)
            content()
                .card()
        }
    }

    private func deviceDetails(_ record: PairedWorkspaceRecord) -> some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 12) {
                detail("Paired", record.pairedAt.formatted(date: .abbreviated, time: .shortened))
                detail("This \(CompanionDeviceName.current)", record.deviceId)
                detail("Workspace", record.workspaceId)
                detail("Machine", record.machineId)
                if let connectionText { detail("Connection", connectionText) }
            }
            .padding(16)
            .frame(maxWidth: .infinity, alignment: .leading)
            .card()
            .padding(16)
        }
        .background(ToolrollTheme.paper.ignoresSafeArea())
        .navigationTitle("Device details")
        .navigationBarTitleDisplayMode(.inline)
    }

    private var updateRowNeedsYou: Bool {
        guard let status = appState.lastUpdateStatus else { return false }
        return (status.state == .available && status.security) || status.state == .needsAttention
    }

    private var updateRowAccent: Color {
        guard let status = appState.lastUpdateStatus else { return ToolrollTheme.muted }
        if updateRowNeedsYou { return appearance.signal }
        switch status.state {
        case .downloading, .waitingForIdle, .restarting, .scheduled: return ToolrollTheme.info
        case .failed, .rolledBack: return ToolrollTheme.danger
        case .done: return ToolrollTheme.success
        default: return ToolrollTheme.muted
        }
    }

    private var updateRowSummary: String? {
        guard let status = appState.lastUpdateStatus else { return nil }
        switch status.state {
        case .available:
            if status.security { return "Security release" }
            return status.to.map { "\($0) available" }
        case .scheduled: return "Scheduled"
        case .downloading: return "Downloading…"
        case .waitingForIdle: return "Waiting for idle"
        case .restarting: return "Restarting…"
        case .done: return status.to.map { "Updated to \($0)" } ?? "Updated"
        case .failed: return "Update failed"
        case .rolledBack: return "Rolled back"
        case .needsAttention: return "Needs attention"
        case .idle, .cancelled: return status.from
        }
    }

    private var statusText: String {
        if appState.isRestartingUpdate {
            return appState.restartingBannerLine ?? "Restarting…"
        }
        switch appState.connection {
        case .connected: return connectionText ?? "Connected"
        case .connecting: return "Connecting…"
        case .unreachable: return "Can't reach your Mac"
        case .refused: return "Removed by your Mac"
        case .damaged: return "Pairing data is damaged"
        default: return "Not connected"
        }
    }

    private var statusColor: Color {
        if appState.isRestartingUpdate { return ToolrollTheme.info }
        switch appState.connection {
        case .connected: return ToolrollTheme.success
        case .unreachable, .refused, .damaged: return ToolrollTheme.danger
        default: return ToolrollTheme.muted
        }
    }

    private var connectionText: String? {
        guard case .connected = appState.connection, let path = appState.connectedPath else { return nil }
        switch path.kind {
        case .direct: return "Connected · same Wi‑Fi"
        case .hosted: return path.host.map { "Connected through \($0)" } ?? "Connected through the relay"
        }
    }

    private func detail(_ label: String, _ value: String) -> some View {
        VStack(alignment: .leading, spacing: 2) {
            Text(label).font(.caption).foregroundStyle(ToolrollTheme.muted)
            Text(value)
                .font(.caption.monospaced())
                .foregroundStyle(ToolrollTheme.ink)
                .textSelection(.enabled)
        }
        .accessibilityElement(children: .combine)
    }
}

/// What protects the connection, in plain words first (Settings and Welcome's "How it's secured").
struct HowItsSecured: View {
    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            Text("Everything between this \(CompanionDeviceName.current) and your Mac is end-to-end encrypted, whether it goes straight over your network or through the relay. The relay can't read it and can't act for you.")
            Text("Keys stay in this \(CompanionDeviceName.current)'s keychain and are never backed up to iCloud.")
            Text("Technical details: Noise_IKpsk2_25519_ChaChaPoly_SHA256 with a per-device pre-shared key from pairing, a six-character transcript code to confirm the pairing, and Ed25519-signed relay tokens. The relay sees IP addresses, timing and message sizes only.")
                .foregroundStyle(ToolrollTheme.muted)
        }
        .font(.footnote)
        .foregroundStyle(ToolrollTheme.ink)
        .fixedSize(horizontal: false, vertical: true)
    }
}
