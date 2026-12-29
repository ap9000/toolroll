import SwiftUI
import ToolrollCompanionCore
import UserNotifications
import ToolrollSharedUI
import struct ToolrollShared.FastApprovals

enum SettingsPage: String {
    case general = "General", agents = "Agents & Models", lead = "Lead", projects = "Projects"
    case macs = "Macs & Pairing", approvals = "Approvals and safety", notifications = "Notifications"
    case terminals = "Terminals"
    case whatsNew = "What's new"
    case appearance = "Appearance", demo = "Demo", security = "Security & Details", about = "About"

    var tile: (symbol: String, tint: Color) {
        switch self {
        case .general: (Vocabulary.Symbols.general, .gray)
        case .agents: (Vocabulary.Symbols.agents, .purple)
        case .lead: (Vocabulary.Symbols.lead, .blue)
        case .projects: (Vocabulary.Symbols.projects, .indigo)
        case .terminals: ("terminal", .gray)
        case .macs: (Vocabulary.Symbols.computers, .teal)
        case .approvals: (Vocabulary.Symbols.approvals, .green)
        case .notifications: (Vocabulary.Symbols.notifications, .red)
        case .appearance: (Vocabulary.Symbols.appearance, .pink)
        case .demo: (Vocabulary.Symbols.demo, .mint)
        case .security: (Vocabulary.Symbols.security, .cyan)
        case .whatsNew: ("sparkles", .blue)
        case .about: (Vocabulary.Symbols.about, .brown)
        }
    }
}

/// A search result opens the same page and control as navigating there by hand.
private struct SettingsLink: Identifiable {
    let page: SettingsPage
    let title: String
    let anchor: String?
    let keywords: String
    let project: String
    let modelQuery: String
    var id: String { "\(page.rawValue)/\(anchor ?? "")/\(project)" }

    init(_ page: SettingsPage, _ title: String? = nil, _ anchor: String? = nil, _ keywords: String = "", project: String = "all", modelQuery: String = "") {
        self.page = page
        self.title = title ?? page.rawValue
        self.anchor = anchor
        self.keywords = keywords
        self.project = project
        self.modelQuery = modelQuery
    }
}

struct SettingsView: View {
    @AppStorage("toolroll.fullResolution") private var fullResolution = false
    @Bindable var appState: CompanionAppState
    var terminalSetup = false
    var initialPage: SettingsPage?
    @Environment(\.dismiss) private var dismiss
    @Environment(\.toolrollAppearance) private var appearance
    @Environment(\.scenePhase) private var phase
    @State private var confirmUnpair = false
    @State private var removing = false
    @State private var showScanner = false
    @State private var search = ""
    @FocusState private var searching: Bool
    @State private var models: AgentSettings?
    @State private var modelProblem: String?
    @State private var alerts: String?
    @State private var policyProblem: String?
    @State private var savingFast = false
    @State private var fastProblem: String?

    private var paired: Bool { appState.pairedRecord != nil && !appState.isDemoMode }
    private var updates: Bool { paired && (appState.supportsUpdates || appState.lastUpdateStatus != nil) }
    private var version: String { Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String ?? "—" }
    private var groups: [[SettingsPage]] {
        [[.general, .agents, .lead, .projects],
         appState.phoneTerminals.offersSettings ? [.macs, .terminals, .approvals, .notifications] : [.macs, .approvals, .notifications],
         [.appearance],
         appState.isDemoMode ? [.demo, .security] : [.security], appState.whatsNewAvailability != .unsupported ? [.whatsNew, .about] : [.about]]
    }

    private func value(_ page: SettingsPage) -> String? {
        switch page {
        case .general: updates ? updateRowSummary : nil
        case .agents: models?.shortName("plan").map { "\($0) plans" } ?? (models == nil ? nil : "Not set")
        case .lead: models?.shortName("lead") ?? (models == nil ? nil : "Off")
        case .projects: models.map { String($0.projects.count) }
        case .macs: paired ? appState.workspaceLabel : "Not paired"
        case .approvals: registered ? DeviceUnlockName.current : appState.passkeyStatus == nil ? nil : "Set up"
        case .notifications: alerts
        case .appearance: appearance.model.value.palette.name
        case .about: version
        case .demo, .security, .whatsNew, .terminals: nil
        }
    }

    private var matches: [SettingsLink] {
        let terms = search.split(whereSeparator: \.isWhitespace)
        var links = groups.joined().map { SettingsLink($0) }
        let roleNames = [("plan", "Plans with", "planner planning"), ("build", "Builds with", "builder"),
                         ("review", "Reviews with", "reviewer"), ("lead", "Lead model", "chat provider conversation")]
        for (role, title, keywords) in roleNames {
            let hasModel = models?.groups(for: role, search: search).isEmpty == false
            links.append(SettingsLink(role == "lead" ? .lead : .agents, title, role,
                                      keywords + " model " + (hasModel ? search : ""), modelQuery: hasModel ? search : ""))
        }
        links += [
            SettingsLink(.general, "Swipe to decide", "swipe", "deck review roadmap inbox"),
            SettingsLink(.agents, "Project defaults", "scope", "all projects overrides reset"),
            SettingsLink(.approvals, "Fast", "fast", "lead plans green releases"),
            SettingsLink(.approvals, "Approval frequency", "policy", "passkey prompt ask every time minutes hours"),
            SettingsLink(.approvals, "Unlock on open", "unlock", "unlock approvals when I open Toolroll"),
            SettingsLink(.approvals, "Always ask", "always", DeviceUnlockName.current),
            SettingsLink(.approvals, "Passkeys", "keys", "iCloud keychain"),
            SettingsLink(.appearance, "Color scheme", "theme", "theme auto system light dark"),
            SettingsLink(.appearance, "Interface style", "interface", "glass classic"),
            SettingsLink(.appearance, "Theme", "palette", Theme.allCases.map(\.name).joined(separator: " ")),
            SettingsLink(.appearance, "Accent", "accent", "system theme ink"),
            SettingsLink(.security, "How it’s secured", "secured", "encryption relay keys noise"),
            SettingsLink(.about, "Version", "version", "build")
        ]
        if appState.unlockOnOpen, let macWindow, macWindow > 0 {
            links.append(SettingsLink(.approvals, "Unlock lasts", "duration", "duration time minutes"))
        }
        if updates { links.append(SettingsLink(.general, "Toolroll updates", "updates", "Mac release")) }
        if appState.approvalsUnlockedUntil(now: .now) != nil { links.append(SettingsLink(.approvals, "Lock now", "lock")) }
        if appState.isDemoMode { links.append(SettingsLink(.demo, "Exit demo", "exit", "sample work")) }
        if paired {
            links += [
                SettingsLink(.macs, "Pair another Mac", "pair", "scan QR code"),
                SettingsLink(.macs, removeTitle, "remove", "unpair forget"),
                SettingsLink(.approvals, registered ? "Add another passkey" : "Set up passkey", "enroll", "register"),
                SettingsLink(.notifications, "Notification settings", "alerts", "alerts sounds badges"),
                SettingsLink(.notifications, "Show task titles", "titles", "widgets Siri lock screen privacy"),
                SettingsLink(.notifications, "Live Activity", "activity", "dynamic island lock screen"),
                SettingsLink(.security, "Device details", "details", "paired workspace machine connection")
            ]
            links += appState.macs.map { SettingsLink(.macs, $0.displayLabel, $0.id, "switch Mac") }
        }
        if let models {
            links += models.projects.map { SettingsLink(.projects, $0.name, "models", "overrides", project: $0.id) }
            if models.canChange {
                links += [SettingsLink(.agents, "Check agents", "check", "sign in status"),
                          SettingsLink(.agents, "Add an agent", "add", "install set up on your Mac")]
                links += models.agents.map { agent in
                    SettingsLink(.agents, agent.name, agent.state == "not-installed" ? "install-" + agent.id : agent.id, agent.id)
                }
            }
        }
        return links.filter { link in
            let words = link.title + " " + link.keywords
            return terms.allSatisfy { words.localizedStandardContains(String($0)) }
        }
    }

    var body: some View {
        NavigationStack {
            if terminalSetup {
                destination(SettingsLink(.approvals, "Set up passkey", "enroll"))
                    .toolbar { Button("Done") { dismiss() } }
            } else if let initialPage {
                destination(SettingsLink(initialPage))
                    .toolbar { closeButton }
                    .onChange(of: appState.chatScope) { _, _ in dismiss() }
            } else { settingsHome }
        }
        .themedSheetBackground()
    }

    private var settingsHome: some View {
        Group {
            List {
                if search.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                    ForEach(groups, id: \.self) { pages in
                        Section {
                            ForEach(pages, id: \.self) { page in
                                row(SettingsLink(page))
                                    .listRowBackground(ToolrollTheme.surface)
                            }
                        }
                    }
                } else {
                    let results = matches
                    if results.isEmpty {
                        ContentUnavailableView.search(text: search)
                            .listRowBackground(Color.clear)
                    } else {
                        ForEach(results) {
                            row($0)
                                .listRowBackground(ToolrollTheme.surface)
                        }
                    }
                }
            }
            .listStyle(.insetGrouped)
            .themedGroupedSurface()
            .scrollDismissesKeyboard(.interactively)
            .safeAreaInset(edge: .bottom) {
                searchBar.padding(.horizontal, 24).padding(.vertical, 8)
            }
            .navigationTitle("Settings")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar { closeButton }
            .task(id: appState.chatScope) { await loadModels() }
            .task {
                await appState.refreshPasskeyStatus()
                await appState.refreshUpdateStatus(quiet: true)
            }
            .onDisappear { searching = false }
        }
        .presentationDetents([.large])
        .onChange(of: appState.chatScope) { _, _ in dismiss() }
        .task(id: phase) {
            guard phase == .active, paired else { return }
            let settings = await UNUserNotificationCenter.current().notificationSettings()
            switch settings.authorizationStatus {
            case .authorized: alerts = "On"
            case .denied: alerts = "Off"
            case .provisional, .ephemeral: alerts = "Quiet"
            default: alerts = nil
            }
        }
        .onChange(of: showScanner) { _, shown in appState.presentingSystemUI = shown }
    }

    private var closeButton: some ToolbarContent {
        ToolbarItem(placement: .cancellationAction) {
            Button("Close Settings", systemImage: Vocabulary.Symbols.close) { dismiss() }
                .accessibilityIdentifier("settings.close")
                .labelStyle(.iconOnly)
                .foregroundStyle(.primary)
                .background {
                    if #unavailable(iOS 26) { RoundedRectangle(cornerRadius: DesignTokens.radiusMd).fill(DesignTokens.surfaceFloat).frame(width: 44, height: 44) }
                }
        }
    }

    private var searchBar: some View {
        HStack(spacing: 8) {
            Image(systemName: Vocabulary.Symbols.search).accessibilityHidden(true)
            TextField("Search Settings", text: $search)
                .textInputAutocapitalization(.never)
                .autocorrectionDisabled()
                .submitLabel(.search)
                .focused($searching)
            if !search.isEmpty {
                Button("Clear search", systemImage: Vocabulary.Symbols.clearSearch) { search = "" }
                    .labelStyle(.iconOnly)
                    .frame(minWidth: 44, minHeight: 44)
                    .foregroundStyle(.secondary)
            }
        }
        .padding(.leading, 14)
        .padding(.trailing, search.isEmpty ? 14 : 2)
        .frame(minHeight: 46)
        .contentShape(Rectangle())
        .onTapGesture { searching = true }
        .modifier(SearchMaterial())
    }

    private struct SearchMaterial: ViewModifier {
        @Environment(\.toolrollInterface) private var style
        @Environment(\.accessibilityReduceTransparency) private var reduceTransparency

        @ViewBuilder func body(content: Content) -> some View {
            let shape = RoundedRectangle(cornerRadius: DesignTokens.radiusGroup)
            if #available(iOS 26, *), !reduceTransparency, style == .glass { content.glassEffect(.regular, in: shape) }
            else if reduceTransparency || style == .classic { content.background(ToolrollTheme.surface, in: shape) }
            else { content.background(style.floating(reduceTransparency: reduceTransparency), in: shape) }
        }
    }

    private func row(_ link: SettingsLink) -> some View {
        let tile = link.page.tile
        let detail = link.anchor == nil ? value(link.page) : link.page.rawValue
        return NavigationLink {
            destination(link)
                .navigationBarTitleDisplayMode(.inline)
                .toolbar { closeButton }
                .navigationDestination(isPresented: $showScanner) {
                    PairingScannerSheet(deviceName: $appState.deviceName, embedded: true) { payload in
                        showScanner = false
                        appState.startPairing(payload: payload)
                    }
                }
        } label: {
            Label {
                ViewThatFits(in: .horizontal) {
                    HStack(spacing: 8) {
                        Text(link.title).fixedSize()
                        Spacer(minLength: 0)
                        if let detail { Text(detail).foregroundStyle(.secondary).fixedSize() }
                    }
                    VStack(alignment: .leading, spacing: 2) {
                        Text(link.title)
                        if let detail { Text(detail).font(.subheadline).foregroundStyle(.secondary) }
                    }
                }
            } icon: {
                Image(systemName: tile.symbol)
                    .resizable()
                    .scaledToFit()
                    .fontWeight(.semibold)
                    .foregroundStyle(.white)
                    .frame(width: 17, height: 17)
                    .frame(width: 26, height: 26)
                    .background(tile.tint, in: RoundedRectangle(cornerRadius: DesignTokens.radiusSm))
            }
            .frame(minHeight: 30)
        }
    }

    @ViewBuilder private func destination(_ link: SettingsLink) -> some View {
        switch link.page {
        case .terminals:
            TerminalAccessView(store: appState.phoneTerminals)
                .id(appState.chatScope)
        case .whatsNew:
            PhoneWhatsNew(appState: appState)
        case .agents, .lead:
            AgentsModelsView(appState: appState, leadOnly: link.page == .lead, focus: link.anchor, modelQuery: link.modelQuery)
                .id(appState.chatScope)
        case .projects where link.project != "all":
            AgentsModelsView(appState: appState, project: link.project).id(appState.chatScope)
        case .security where link.anchor == "secured":
            secured
        case .security where link.anchor == "details":
            deviceDetails
        default:
            ScrollViewReader { scroll in
                Form {
                    Group {
                        switch link.page {
                        case .general: general
                        case .projects: projects
                        case .macs: macs
                        case .approvals: approvals
                        case .notifications: notifications
                        case .appearance: appearanceSettings
                        case .demo:
                            if appState.isDemoMode {
                                Text("You’re looking at sample work. Nothing leaves this \(CompanionDeviceName.current).")
                                Button("Exit demo") {
                                    appState.exitDemoMode()
                                    dismiss()
                                }.id("exit")
                            }
                        case .security:
                            NavigationLink("How it’s secured") { secured }
                            if paired { NavigationLink("Device details") { deviceDetails } }
                        case .about:
                            LabeledContent("Toolroll", value: version).id("version")
                            if let build = Bundle.main.object(forInfoDictionaryKey: "CFBundleVersion") as? String {
                                LabeledContent("Build", value: build)
                            }
                        case .lead, .agents, .whatsNew, .terminals: EmptyView()
                        }
                    }
                    .themedRowSurface()
                }
                .themedGroupedSurface()
                .navigationTitle(link.page.rawValue)
                .onAppear { if let anchor = link.anchor { scroll.scrollTo(anchor, anchor: .center) } }
            }
        }
    }

    private func loadModels() async {
        let pairing = appState.chatScope
        modelProblem = nil
        do {
            let read = try await appState.agentSettings(project: "all", check: false)
            guard !Task.isCancelled, pairing == appState.chatScope else { return }
            models = read
        } catch {
            guard !Task.isCancelled, pairing == appState.chatScope else { return }
            models = nil
            modelProblem = modelLoadProblem(error)
        }
    }

    @ViewBuilder private var projects: some View {
        if let models {
            if models.projects.isEmpty {
                ContentUnavailableView("No projects", systemImage: Vocabulary.Symbols.folder, description: Text("Add a project on your Mac."))
            }
            ForEach(models.projects) { project in
                NavigationLink(project.name) {
                    AgentsModelsView(appState: appState, project: project.id).id(appState.chatScope)
                }
            }
        } else if let modelProblem {
            Text(modelProblem)
            Button("Reload") { Task { await loadModels() } }
        } else {
            ProgressView("Loading projects…").task { await loadModels() }
        }
    }

    @ViewBuilder private var general: some View {
        Toggle("Keep images at full resolution", isOn: $fullResolution)
        Section {
            Toggle("Swipe to decide", isOn: Bindable(appearance).swipeToDecide)
                .accessibilityIdentifier("appearance.swipeToDecide")
                .id("swipe")
        } footer: {
            Text("Review decisions and Roadmap Inbox as a deck on this \(CompanionDeviceName.current).")
        }
        if updates, let mac = appState.activeMacID {
            NavigationLink {
                UpdateSheet(appState: appState, targetMacID: mac, embedded: true)
            } label: {
                LabeledContent("Toolroll updates", value: updateRowSummary ?? "")
            }.id("updates")
        }
    }

    @ViewBuilder private var notifications: some View {
        if paired {
            Section {
                if let url = URL(string: UIApplication.openNotificationSettingsURLString) {
                    Link(destination: url) {
                        LabeledContent("Notification settings", value: alerts ?? "")
                    }.id("alerts")
                }
                Toggle("Only when something needs me", isOn: $appState.onlyWhenNeeded)
                if appState.pushPreferencePending {
                    Button("Sync alerts with Mac") { Task { await appState.syncPushTokens() } }
                }
            }
            SystemSurfacesSettingsSection()
        } else {
            Section {
                Text("Pair a Mac to receive notifications about your work.")
                    .foregroundStyle(.secondary)
            }
        }
        // Only what this iPhone can honour. The Mac decides which pushes it sends, and iOS shows them as they arrive:
        // per-state alert, sound and badge choices would only hold while the app is open, so they aren't offered here.
        Section {
            ForEach(WorkStatusKind.allCases) { kind in
                Toggle(isOn: notificationBinding(kind, \.listBadge)) {
                    Label {
                        Text(kind.title)
                    } icon: {
                        StatusGlyph(state: kind, animate: false)
                    }
                }
            }
        } header: {
            Text("Status in lists")
        } footer: {
            Text("These choose which states show a symbol in your lists. Needs you and Error alerts always reach this iPhone. Done and Working updates arrive as normal pushes unless Only when something needs me is on. Banners and sounds are set in Notification settings.")
        }
    }

    private func notificationBinding(_ kind: WorkStatusKind, _ keyPath: WritableKeyPath<NotificationChannelSettings, Bool>) -> Binding<Bool> {
        Binding(
            get: { appState.notificationPreferences[kind][keyPath: keyPath] },
            set: { appState.notificationPreferences[kind][keyPath: keyPath] = $0 }
        )
    }

    private var appearanceSettings: some View {
        AppearancePicker(appearance.model)
            .task { await appearance.synchronize(appState) }
    }

    @ViewBuilder private var macs: some View {
        if paired {
            MacsSettingsRows(appState: appState, activeStatus: statusText, activeStatusColor: statusColor,
                             onSwitched: { dismiss() }, onPairAnother: { showScanner = true })
            Section {
                Button(role: .destructive) { confirmUnpair = true } label: {
                    HStack {
                        Text(removeTitle)
                        if removing { ProgressView().accessibilityLabel("Removing") }
                    }
                }
                .id("remove")
                .disabled(removing)
                .confirmationDialog(removeTitle, isPresented: $confirmUnpair, titleVisibility: .visible) {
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
                        ? "You’ll need to pair again to see this Mac’s work. Your other Macs stay paired."
                        : "You’ll need to pair again to see your work on this \(CompanionDeviceName.current).")
                }
            } footer: {
                Text(appState.isTerminal
                    ? "Removes the pairing and its keys from this \(CompanionDeviceName.current). Your Mac already removed it."
                    : "Removes the keys from this \(CompanionDeviceName.current) and asks \(appState.workspaceLabel) to forget it.")
            }
        } else {
            Text(appState.isDemoMode ? "Exit demo to pair a Mac." : "No Mac paired.")
        }
    }

    private var removeTitle: String {
        if appState.isTerminal { return "Remove from this \(CompanionDeviceName.current)…" }
        return appState.macs.count > 1 ? "Remove \(appState.workspaceLabel)…" : "Remove this \(CompanionDeviceName.current)…"
    }

    private var registered: Bool { appState.isDemoMode || appState.passkeyStatus?.registered == true }
    private var macWindow: Int? { appState.passkeyStatus?.windowMinutes }

    @ViewBuilder private var approvals: some View {
        if paired, let fast = appState.passkeyStatus?.fast {
            Section {
                Toggle("Fast", isOn: Binding(get: { fast.on }, set: { wanted in
                    savingFast = true
                    Task {
                        fastProblem = await appState.changeFast(on: wanted, digest: fast.digest)
                        savingFast = false
                    }
                }))
                .disabled(!registered || savingFast || appState.actionInFlight || fast.problem != nil)
                .id("fast")
                Text(FastApprovals.summary)
                if !fast.projects.isEmpty {
                    DisclosureGroup("Projects (\(fast.projects.count))") { Text(fast.projects.joined(separator: ", ")) }
                }
                if let restore = fast.restore { Text(restore) }
                if let problem = fast.problem ?? fastProblem { Text(problem).foregroundStyle(ToolrollTheme.danger) }
                if !registered { Text("Set up a passkey below to use Fast.") }
            } footer: {
                Text(FastApprovals.exceptions)
            }
            .tint(appearance.toggleTint)
        }
        Section {
            TimelineView(.periodic(from: .now, by: 30)) { context in
                if let until = appState.approvalsUnlockedUntil(now: context.date) {
                    HStack {
                        Label("Unlocked until \(until.formatted(date: .omitted, time: .shortened))", systemImage: Vocabulary.Symbols.unlocked)
                        Spacer()
                        Button("Lock now") { Task { _ = await appState.lockPasskeyApprovals() } }
                            .disabled(appState.actionInFlight)
                    }
                } else {
                    Label { labelStack(registered ? "Approvals locked" : "No passkey yet", lockedDetail) } icon: { Image(systemName: Vocabulary.Symbols.locked) }
                }
            }.id("lock")
            if let policy = appState.passkeyStatus?.policy, paired {
                Picker(selection: Binding(
                    get: { policy.minutes },
                    set: { chosen in Task { policyProblem = await appState.setApprovalPolicy(minutes: chosen) } }
                )) {
                    ForEach(PhoneApprovalPolicy.choices, id: \.self) { minutes in
                        Text(minutes == PhoneApprovalPolicy.defaultMinutes ? "Ask once, then 1 hour (Recommended)" : PhoneApprovalPolicy.words(minutes)).tag(minutes)
                    }
                } label: {
                    labelStack("Approvals", policy.source == "phone" ? "Saved on your Mac for this \(CompanionDeviceName.current)" : "Uses your Mac’s setting")
                }
                .pickerStyle(.menu)
                .accessibilityLabel("Approvals: \(policy.words)")
                .id("policy")
                if let policyProblem { Text(policyProblem).foregroundStyle(ToolrollTheme.danger) }
            } else {
                LabeledContent("Passkey prompt", value: windowText).id("policy")
            }
        } footer: {
            Text("Shipping, landing, protected work, exceptions and model changes always ask for your passkey.")
        }

        Section {
            Toggle(isOn: $appState.unlockOnOpen) {
                labelStack("Unlock approvals when I open Toolroll", "One \(DeviceUnlockName.current) covers routine approvals.")
            }.id("unlock")
            if appState.unlockOnOpen, let macWindow, macWindow > 0 {
                Picker("Unlock lasts", selection: Binding(
                    get: { AppLockPolicy.minutes(chosen: appState.unlockMinutes, macWindow: macWindow) },
                    set: { appState.unlockMinutes = $0 }
                )) {
                    ForEach(AppLockPolicy.lengths(macWindow: macWindow), id: \.self) { minutes in
                        Text(AppLockPolicy.durationWords(minutes)).tag(minutes)
                    }
                }.id("duration")
            }
            Toggle(isOn: $appState.alwaysAsk) {
                labelStack("Always ask on this \(CompanionDeviceName.current)", "\(DeviceUnlockName.current) for every approval, whatever the Mac allows")
            }.id("always")
        }
        .tint(appearance.toggleTint)

        Section {
            if let list = appState.passkeyStatus?.passkeys, !list.isEmpty {
                ForEach(Array(list.enumerated()), id: \.offset) { _, key in
                    LabeledContent { Text("Active") } label: { labelStack(key.label, addedText(key.createdAt)) }
                }
            } else {
                LabeledContent("Passkeys", value: passkeyCountText)
            }
            if paired {
                Button {
                    Task { _ = await appState.enrollPasskey() }
                } label: {
                    HStack {
                        Text(registered ? "Add another passkey" : "Set up passkey")
                        if appState.actionInFlight { ProgressView() }
                    }
                }
                .disabled(!appState.canRunActions || appState.actionInFlight)
                .id("enroll")
            }
            if let message = appState.passkeyMessage {
                Text(message.text).font(.footnote).foregroundStyle(message.isError ? ToolrollTheme.danger : ToolrollTheme.success)
            }
        }.id("keys")
    }

    private var secured: some View {
        Form { HowItsSecured().themedRowSurface() }
            .themedGroupedSurface()
            .navigationTitle("How it’s secured")
    }

    private var deviceDetails: some View {
        Form {
            Group {
                if let record = appState.pairedRecord, paired {
                    LabeledContent("Paired", value: record.pairedAt.formatted(date: .abbreviated, time: .shortened))
                    if let connectionText { LabeledContent("Connection", value: connectionText) }
                    Section {
                        detail("This \(CompanionDeviceName.current)", record.deviceId)
                        detail("Workspace", record.workspaceId)
                        detail("Machine", record.machineId)
                    }
                }
            }
            .themedRowSurface()
        }
        .themedGroupedSurface()
        .navigationTitle("Device details")
    }

    private func labelStack(_ title: String, _ detail: String) -> some View {
        VStack(alignment: .leading, spacing: 2) {
            Text(title)
            Text(detail).font(.footnote).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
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

    private func addedText(_ iso: String?) -> String {
        guard let date = RelativeTime.date(iso) else { return "iCloud Keychain" }
        return "Added \(date.formatted(.dateTime.month(.abbreviated).day())) · iCloud Keychain"
    }

    private var passkeyCountText: String {
        guard let status = appState.passkeyStatus else { return appState.isDemoMode ? "Demo" : appState.isOffline ? "Unavailable offline" : "Checking…" }
        if status.count == 0 { return "None on your account yet" }
        return status.count == 1 ? "1 on your account" : "\(status.count) on your account"
    }

    private var windowText: String {
        guard let mins = macWindow else { return appState.isDemoMode ? "Demo" : appState.isOffline ? "—" : "Checking…" }
        switch mins {
        case 0: return "Every approval"
        case 60: return "Once per hour"
        case 480: return "Once every 8 hours"
        default: return "Once per \(mins) min"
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
                .font(.caption)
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
