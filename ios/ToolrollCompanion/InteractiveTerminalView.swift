import ToolrollCompanionCore
import SwiftUI
import ToolrollSharedUI

/// Main interactive terminal screen — Direction A (full-width grid) and Direction B (inset workspace comparison).
struct InteractiveTerminalScreen: View {
    @Bindable var store: PhoneTerminalStore
    let sessionID: String
    let direction: TerminalVisualDirection
    var onReturnToChat: (() -> Void)? = nil
    var onEndDirectTerminal: (() async throws -> Void)? = nil
    var onDemoInput: ((Data, @escaping @MainActor (Data) -> Void) -> Void)? = nil
    var isActiveInContainer: Bool = true

    @Environment(\.dismiss) private var dismiss
    @Environment(\.openRoute) private var openRoute
    @Environment(\.verticalSizeClass) private var verticalSizeClass
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.toolrollAppearance) private var appearance
    @ScaledMetric(relativeTo: .callout) private var scaledDefaultPointSize: CGFloat = 13

    @State private var surfaceController = TerminalSurfaceController()
    @State private var showTakeControl = false
    @State private var showDetails = false
    @State private var showTextSize = false
    @State private var showNewShell = false
    @State private var showEndDirectAlert = false
    @State private var endingDirect = false
    @State private var endDirectError: String? = nil
    @State private var shouldAutoFocus = false
    @State private var restoreFocusAfterFind = false
    @FocusState private var findFieldFocused: Bool

    @Environment(\.scenePhase) private var scenePhase

    private var session: InteractiveTerminalSession? {
        store.session(id: sessionID)
    }

    private var isLandscape: Bool {
        verticalSizeClass == .compact
    }

    private var isWriting: Bool {
        guard let session else { return false }
        return session.owner.isThisDevice && session.connectionState.isLiveConnected
    }

    private var keyboardUp: Bool {
        isWriting && surfaceController.isKeyboardVisible
    }

    private var effectivePointSize: Int {
        store.effectivePointSize(scaledDefault: scaledDefaultPointSize)
    }

    private var navTitleText: String {
        if let pinching = surfaceController.pinchingPointSize {
            return "\(pinching) pt"
        }
        guard !surfaceController.revoked, let session else { return "Terminal" }
        return direction == .insetWorkspace ? session.projectName : session.title
    }

    private var navSubtitleText: String? {
        guard surfaceController.failure == nil, let session else { return nil }
        if surfaceController.pinchingPointSize != nil { return nil }
        // Collapse subtitle in landscape (design.md §3B).
        if isLandscape && !session.connectionState.showsReconnectingSubtitle && !session.connectionState.showsConnectingSubtitle {
            return nil
        }
        if session.connectionState.showsConnectingSubtitle { return "Connecting…" }
        if session.connectionState.showsReconnectingSubtitle { return "Reconnecting…" }
        return direction == .insetWorkspace ? session.title : session.projectName
    }

    private var sessionSwitcherMenu: TerminalSessionSwitcherMenu {
        TerminalSessionSwitcherMenu(
            enabled: isActiveInContainer && onReturnToChat == nil && !surfaceController.isFinding && surfaceController.failure == nil,
            sessions: store.sessions,
            currentID: sessionID,
            canStartNew: !store.startProjects.isEmpty,
            onSelect: { nextID in
                guard nextID != sessionID else { return }
                surfaceController.hideKeyboard()
                openRoute(.terminalSession(id: nextID, direction: direction))
            },
            onNewShell: { showNewShell = true },
            onAllTerminals: {
                surfaceController.hideKeyboard()
                openRoute(.terminals(project: nil))
            }
        )
    }

    @ViewBuilder
    private var terminalRootContent: some View {
        Group {
            if let problem = surfaceController.failure {
                VStack(spacing: 12) {
                    Text(problem)
                        .font(.headline)
                        .foregroundStyle(ToolrollTheme.ink)
                        .multilineTextAlignment(.center)
                    if surfaceController.revoked {
                        Button {
                            dismiss()
                        } label: {
                            Text("Back")
                                .font(.body.weight(.semibold))
                                .foregroundStyle(appearance.tintText)
                                .frame(minHeight: DesignTokens.targetTouch)
                                .padding(.horizontal, 16)
                                .contentShape(Rectangle())
                        }
                        .buttonStyle(.plain)
                    } else {
                        Button {
                            surfaceController.failure = nil
                            surfaceController.retry = UUID()
                        } label: {
                            Text(problem.contains("open") || problem.contains("reach") ? "Retry" : "Reconnect")
                                .font(.body.weight(.semibold))
                                .foregroundStyle(appearance.tintText)
                                .frame(minHeight: DesignTokens.targetTouch)
                                .padding(.horizontal, 16)
                                .contentShape(Rectangle())
                        }
                        .buttonStyle(.plain)
                    }
                }
                .padding(.horizontal, 32)
                .frame(maxWidth: .infinity, maxHeight: .infinity)
                .background(ToolrollTheme.paper.ignoresSafeArea())
            } else if let session {
                if direction == .insetWorkspace {
                    directionBLayout(session)
                } else {
                    directionALayout(session)
                }
            } else {
                VStack(spacing: 12) {
                    Text("Terminal unavailable")
                        .font(.headline)
                        .foregroundStyle(ToolrollTheme.ink)
                    Button {
                        openRoute(.terminals(project: nil))
                    } label: {
                        Text("View terminals")
                            .font(.body.weight(.semibold))
                            .foregroundStyle(appearance.tintText)
                            .frame(minHeight: DesignTokens.targetTouch)
                            .padding(.horizontal, 16)
                            .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                }
                .frame(maxWidth: .infinity, maxHeight: .infinity)
                .background(ToolrollTheme.paper.ignoresSafeArea())
            }
        }
    }

    var body: some View {
        terminalRootContent
        .phoneTitle(isActiveInContainer ? navTitleText : "", opensMenu: isActiveInContainer && onReturnToChat == nil && store.sessions.count > 1)
        .navigationBarTitleDisplayMode(.inline)
        .navigationBarBackButtonHidden(isActiveInContainer && onReturnToChat != nil)
        .modifier(TerminalNavSubtitle(text: isActiveInContainer ? navSubtitleText : nil))
        .modifier(sessionSwitcherMenu)
        .toolbar((isActiveInContainer && surfaceController.isFinding) ? .hidden : .visible, for: .navigationBar)
        .toolbar(isActiveInContainer ? .hidden : .automatic, for: .tabBar)
        .toolbar {
            if isActiveInContainer, let session, !surfaceController.isFinding, surfaceController.failure == nil {
                terminalToolbar(session)
            }
        }
        .onChange(of: isActiveInContainer) { _, active in
            if !active { surfaceController.hideKeyboard() }
        }
        .sheet(isPresented: $showTakeControl) {
            if let session {
                TerminalDecision(store: store, session: session) { _ in
                    showTakeControl = false
                    shouldAutoFocus = true
                    surfaceController.focusKeyboard()
                }
            }
        }
        .sheet(isPresented: $showDetails) {
            if let session {
                TerminalDetailsSheet(
                    session: session,
                    columns: surfaceController.columns,
                    rows: surfaceController.rows
                )
            }
        }
        .sheet(isPresented: $showTextSize) {
            TerminalTextSizeSheet(
                store: store,
                scaledDefault: scaledDefaultPointSize
            ) { nextPointSize in
                surfaceController.applyFontPointSize(nextPointSize)
            }
        }
        .alert("End this terminal?", isPresented: $showEndDirectAlert) {
            Button("End terminal", role: .destructive) {
                guard let onEndDirectTerminal, !endingDirect else { return }
                endingDirect = true
                Task {
                    defer { endingDirect = false }
                    do {
                        try await onEndDirectTerminal()
                    } catch {
                        endDirectError = error.localizedDescription
                    }
                }
            }
            Button("Cancel", role: .cancel) {}
        } message: {
            Text("Claude stops running in the terminal. Your chat history and changes stay.")
        }
        .alert("Couldn't end terminal", isPresented: Binding(
            get: { endDirectError != nil },
            set: { if !$0 { endDirectError = nil } }
        )) {
            Button("OK", role: .cancel) { endDirectError = nil }
        } message: {
            Text(endDirectError ?? "")
        }
        .sheet(isPresented: $showNewShell) {
            if let session {
                let target = makeNewShellTarget(from: session)
                NewShellSheet(store: store, fixedTarget: target) { created in
                    showNewShell = false
                    openRoute(.terminalSession(id: created.id, direction: direction))
                }
            }
        }
        .sheet(isPresented: Binding(
            get: { surfaceController.pendingPastePreview != nil },
            set: { if !$0 { surfaceController.cancelPaste() } }
        )) {
            if let preview = surfaceController.pendingPastePreview {
                TerminalPasteReviewSheet(text: preview) {
                    surfaceController.commitReviewedPaste(preview)
                }
            }
        }
        .alert("Can’t paste this text", isPresented: Binding(
            get: { surfaceController.pasteRejectedMessage != nil },
            set: { if !$0 { surfaceController.pasteRejectedMessage = nil } }
        )) {
            Button("Done", role: .cancel) { surfaceController.pasteRejectedMessage = nil }
        } message: {
            Text(surfaceController.pasteRejectedMessage ?? "Remove control characters or paste less text.")
        }
        .onAppear {
            configureControllerCallbacks()
            if surfaceController.view?.isHidden == true { surfaceController.retry = UUID() }
            if session?.owner.isThisDevice == true {
                shouldAutoFocus = true
            }
        }
        .onDisappear {
            surfaceController.onFind = nil
            surfaceController.onFontOffsetChange = nil
            surfaceController.detach(blank: true)
            if store.activeSurface === surfaceController { store.activeSurface = nil }
            store.releaseControl(sessionID: sessionID)
        }
        .onChange(of: showDetails || showTextSize || showNewShell || surfaceController.link != nil) { _, suspended in
            surfaceController.reviewing = suspended
            if suspended { surfaceController.stopEvents() } else { surfaceController.resumeEvents() }
        }
        .onChange(of: surfaceController.failure) { _, failure in
            guard failure != nil else { return }
            showDetails = false
            showTakeControl = false
            showTextSize = false
            showNewShell = false
        }
        .onChange(of: scenePhase) { _, phase in
            if phase != .active { surfaceController.stopEvents() }
            if phase == .background {
                showTakeControl = false
                showDetails = false
                showTextSize = false
                showNewShell = false
                surfaceController.detach(blank: true)
            } else if phase == .active {
                if store.session(id: sessionID) == nil {
                    Task { await store.refresh(); surfaceController.retry = UUID() }
                } else if surfaceController.view?.isHidden == true {
                    surfaceController.retry = UUID()
                } else {
                    surfaceController.resumeEvents()
                }
            }
        }
        .onReceive(NotificationCenter.default.publisher(for: UIApplication.didReceiveMemoryWarningNotification)) { _ in
            surfaceController.detach(blank: true)
            surfaceController.failure = "Too much output to display."
        }
        .alert("Paste mode changed.", isPresented: $surfaceController.pasteChanged) {
            Button("Review again") { surfaceController.requestPasteFromClipboard() }
        }
        .sheet(isPresented: Binding(get: { surfaceController.link != nil }, set: { if !$0 { surfaceController.link = nil } })) {
            if let url = surfaceController.link {
                NavigationStack {
                    ScrollView {
                        VStack(alignment: .leading, spacing: 12) {
                            if let host = url.host, !host.isEmpty {
                                Text(host)
                                    .font(.headline)
                                    .foregroundStyle(ToolrollTheme.ink)
                            }
                            Text(url.absoluteString)
                                .font(.footnote.monospaced())
                                .foregroundStyle(ToolrollTheme.muted)
                                .textSelection(.enabled)
                                .frame(maxWidth: .infinity, alignment: .leading)
                        }
                        .padding(20)
                    }
                    .background(ToolrollTheme.paper.ignoresSafeArea())
                    .phoneTitle("Open link in browser?")
                    .navigationBarTitleDisplayMode(.inline)
                    .toolbar {
                        ToolbarItem(placement: .cancellationAction) { Button("Cancel") { surfaceController.link = nil } }
                        ToolbarItem(placement: .confirmationAction) {
                            Button("Open") {
                                guard surfaceController.link == url, TerminalCodec.link(url.absoluteString) == url else { return }
                                surfaceController.link = nil
                                UIApplication.shared.open(url)
                            }
                        }
                    }
                }
                .presentationBackground(ToolrollTheme.paper)
                .presentationDetents([.medium, .large])
                .presentationDragIndicator(.visible)
            }
        }
    }

    // MARK: - Direction A: Full-width grid (recommended)

    @ViewBuilder
    private func directionALayout(_ session: InteractiveTerminalSession) -> some View {
        VStack(spacing: 0) {
            if surfaceController.isFinding {
                findBar(surfaceBackground: ToolrollTheme.terminalBg)
            }
            terminalCanvas(session)
            if let bar = bottomStatusModel(for: session) {
                bottomStatusBarA(bar)
                    .transition(.opacity)
            }
        }
        .padding(.bottom, surfaceController.isFinding ? 0 : surfaceController.keyboardBottomPadding)
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .background(ToolrollTheme.terminalBg.ignoresSafeArea())
        .ignoresSafeArea(surfaceController.isFinding ? [] : .keyboard, edges: .bottom)
        .animation(reduceMotion ? nil : .spring(duration: 0.20, bounce: 0), value: isWriting)
        .animation(reduceMotion ? nil : .spring(duration: 0.20, bounce: 0), value: session.connectionState)
    }

    // MARK: - Direction B: Inset workspace (comparison)

    @ViewBuilder
    private func directionBLayout(_ session: InteractiveTerminalSession) -> some View {
        VStack(spacing: 12) {
            if surfaceController.isFinding {
                findBar(surfaceBackground: ToolrollTheme.paper)
            }
            terminalCanvas(session)
                .background(ToolrollTheme.surface)
                .clipShape(RoundedRectangle(cornerRadius: DesignTokens.radiusXl, style: .continuous))
                .padding(.horizontal, 16)
                .padding(.top, 8)
            if let bar = bottomStatusModel(for: session) {
                bottomStatusBarB(bar)
                    .padding(.horizontal, 16)
                    .padding(.bottom, 8)
            }
        }
        .padding(.bottom, surfaceController.isFinding ? 0 : surfaceController.keyboardBottomPadding)
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .background(ToolrollTheme.paper.ignoresSafeArea())
        .ignoresSafeArea(surfaceController.isFinding ? [] : .keyboard, edges: .bottom)
        .animation(reduceMotion ? nil : .spring(duration: 0.30, bounce: 0), value: isWriting)
    }

    // MARK: - Terminal Canvas

    @ViewBuilder
    private func terminalCanvas(_ session: InteractiveTerminalSession) -> some View {
        InteractiveTerminalSurface(
            demo: store.demoMode,
            sessionID: session.id,
            initialANSI: session.initialANSI,
            isAlternateScreen: session.isAlternateScreen,
            isWritable: isWriting,
            isConnecting: session.connectionState == .connecting,
            autoFocusWhenWritable: shouldAutoFocus || !store.demoMode,
            direction: direction,
            pointSize: effectivePointSize,
            scaledDefault: scaledDefaultPointSize,
            fontOffset: store.fontOffset,
            isHidden: !isActiveInContainer,
            onDemoInput: onDemoInput,
            controller: surfaceController
        )
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .clipped()
        .overlay(alignment: .bottomTrailing) {
            // Show the floating Latest pill only when the toolbar slot is occupied by Hide keyboard so Latest never duplicates.
            if surfaceController.isScrolledUp && !surfaceController.isFinding && keyboardUp && !isLandscape {
                Button {
                    surfaceController.scrollToBottom()
                } label: {
                    Label("Latest", systemImage: "arrow.down.to.line")
                        .font(.footnote.weight(.semibold))
                        .foregroundStyle(ToolrollTheme.ink)
                        .padding(.horizontal, 12)
                        .padding(.vertical, 8)
                        .background(ToolrollTheme.surface, in: Capsule())
                        .shadow(color: DesignTokens.separator.opacity(0.35), radius: 8, y: 3)
                }
                .buttonStyle(.plain)
                .padding(.trailing, 14)
                .padding(.bottom, 16)
                .transition(.opacity.combined(with: .scale(scale: 0.92)))
                .accessibilityLabel("Jump to latest output")
                .accessibilityIdentifier("terminal.jumpLatest")
            }
        }
        .animation(ToolrollMotion.fast(reduceMotion: reduceMotion), value: surfaceController.isScrolledUp)
        .id(surfaceController.retry)
        .task(id: surfaceController.mounted) {
            await surfaceController.start(store: store, id: session.id)
        }
    }

    // MARK: - Toolbar & More Menu (design.md §3B)

    @ToolbarContentBuilder
    private func terminalToolbar(_ session: InteractiveTerminalSession) -> some ToolbarContent {
        let hideKeyboardInBar = keyboardUp && !isLandscape
        let latestInBar = surfaceController.isScrolledUp && !hideKeyboardInBar
        let findInBar = !hideKeyboardInBar && !latestInBar

        if let onReturnToChat {
            ToolbarItem(placement: .topBarLeading) {
                Button {
                    surfaceController.hideKeyboard()
                    onReturnToChat()
                } label: {
                    Label("Chat", systemImage: "bubble.left")
                        .labelStyle(.titleAndIcon)
                }
                .accessibilityLabel("Chat")
                .accessibilityIdentifier("terminal.returnToChat")
            }
        }

        ToolbarItemGroup(placement: .topBarTrailing) {
            if hideKeyboardInBar {
                Button {
                    surfaceController.hideKeyboard()
                } label: {
                    Image(systemName: "keyboard.chevron.compact.down")
                }
                .accessibilityLabel("Hide keyboard")
                .accessibilityIdentifier("terminal.hideKeyboard")
            } else if latestInBar {
                Button {
                    surfaceController.scrollToBottom()
                } label: {
                    Image(systemName: "arrow.down.to.line")
                }
                .accessibilityLabel("Latest output")
                .accessibilityIdentifier("terminal.latestOutput")
            } else if findInBar {
                Button {
                    openFind()
                } label: {
                    Image(systemName: "magnifyingglass")
                }
                .accessibilityLabel("Find")
                .accessibilityIdentifier("terminal.find")
                .keyboardShortcut("f", modifiers: .command)
            }

            Menu {
                // Exact order per design.md §3B:
                // conditional Latest output (portrait + keyboard up), conditional Find, conditional Show keyboard,
                // then Paste (writer only), Text size, Clear screen, Details, Release control (writer only).
                if hideKeyboardInBar && surfaceController.isScrolledUp {
                    Button("Latest output", systemImage: "arrow.down.to.line") {
                        surfaceController.scrollToBottom()
                    }
                }
                if !findInBar {
                    Button("Find", systemImage: "magnifyingglass") {
                        openFind()
                    }
                }
                if isWriting && !keyboardUp {
                    Button("Show keyboard", systemImage: "keyboard") {
                        surfaceController.focusKeyboard()
                    }
                }
                if isWriting {
                    Button("Paste", systemImage: "doc.on.clipboard") {
                        surfaceController.requestPasteFromClipboard()
                    }
                    Menu("Quick commands", systemImage: "bolt") {
                        Button("Send Ctrl-C (^C)", systemImage: "stop.circle") {
                            surfaceController.sendQuickSequence("\u{03}")
                        }
                        Button("Send Ctrl-L (^L)", systemImage: "arrow.clockwise") {
                            surfaceController.sendQuickSequence("\u{0c}")
                        }
                        Divider()
                        // Insert snippets for review without trailing Return so running programs never receive unintended Enter.
                        Button("Insert git status") {
                            surfaceController.sendQuickSequence("git status")
                        }
                        Button("Insert git diff --stat") {
                            surfaceController.sendQuickSequence("git diff --stat")
                        }
                        Button("Insert ls -la") {
                            surfaceController.sendQuickSequence("ls -la")
                        }
                    }
                }
                Button("Text size", systemImage: "textformat.size") {
                    showTextSize = true
                }
                Button(
                    surfaceController.isClearedLocally ? "Show cleared text" : "Clear screen",
                    systemImage: surfaceController.isClearedLocally ? "arrow.uturn.backward" : "eraser"
                ) {
                    if surfaceController.isClearedLocally {
                        surfaceController.restoreClearedScreen()
                    } else {
                        surfaceController.clearScreenLocally()
                    }
                }
                .disabled(session.isAlternateScreen || !surfaceController.canRestore)
                .keyboardShortcut("k", modifiers: .command)

                Button("Details", systemImage: "info.circle") {
                    showDetails = true
                }
                if isWriting {
                    Divider()
                    Button("Release control", systemImage: "lock") {
                        surfaceController.hideKeyboard()
                        if store.demoMode { store.releaseControl(sessionID: session.id) } else { surfaceController.release() }
                    }
                }
                if session.canControl, onEndDirectTerminal != nil {
                    Divider()
                    Button("End terminal", systemImage: "xmark.circle", role: .destructive) {
                        surfaceController.hideKeyboard()
                        showEndDirectAlert = true
                    }
                    .accessibilityIdentifier("terminal.endDirect")
                }
            } label: {
                Image(systemName: "ellipsis")
            }
            .accessibilityLabel("More")
            .accessibilityIdentifier("terminal.more")

            if isLandscape && keyboardUp {
                Button {
                    surfaceController.hideKeyboard()
                } label: {
                    Image(systemName: "keyboard.chevron.compact.down")
                }
                .accessibilityLabel("Hide keyboard")
                .accessibilityIdentifier("terminal.hideKeyboard")
            }
        }
    }

    // MARK: - Find Bar (design.md §3E)

    @ViewBuilder
    private func findBar(surfaceBackground: Color) -> some View {
        VStack(spacing: 0) {
            HStack(spacing: 10) {
                HStack(spacing: 6) {
                    Image(systemName: "magnifyingglass")
                        .font(.subheadline)
                        .foregroundStyle(ToolrollTheme.muted)
                        .accessibilityHidden(true)
                    TextField("Find in terminal", text: $surfaceController.searchNeedle)
                        .focused($findFieldFocused)
                        .font(.body)
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                        .submitLabel(.search)
                        .onSubmit { surfaceController.nextMatch() }
                        .onChange(of: surfaceController.searchNeedle) { _, _ in
                            surfaceController.updateSearch()
                        }
                        .accessibilityIdentifier("terminal.find.field")
                    if !surfaceController.searchNeedle.isEmpty {
                        Button {
                            surfaceController.searchNeedle = ""
                            surfaceController.updateSearch()
                        } label: {
                            Image(systemName: "xmark.circle.fill")
                                .font(.subheadline)
                                .foregroundStyle(ToolrollTheme.muted)
                                .frame(width: 28, height: 28)
                                .contentShape(Rectangle())
                        }
                        .buttonStyle(.plain)
                        .accessibilityLabel("Clear search")
                    }
                }
                .padding(.horizontal, 10)
                .frame(minHeight: 38)
                .background(
                    ToolrollTheme.subtleFill,
                    in: RoundedRectangle(cornerRadius: DesignTokens.radiusMd, style: .continuous)
                )

                Button("Done") {
                    closeFind()
                }
                .buttonStyle(.plain)
                .font(.body.weight(.semibold))
                .foregroundStyle(appearance.tintText)
                .frame(minHeight: DesignTokens.targetTouch)
                .contentShape(Rectangle())
                .accessibilityIdentifier("terminal.find.done")
            }
            .padding(.horizontal, 16)
            .padding(.top, 6)
            .padding(.bottom, 2)

            HStack(spacing: 4) {
                if !surfaceController.searchNeedle.isEmpty {
                    Text(findCountLabel)
                        .font(.footnote.monospacedDigit())
                        .foregroundStyle(ToolrollTheme.muted)
                        .accessibilityIdentifier("terminal.find.count")
                }
                Spacer(minLength: 0)
                Button {
                    surfaceController.previousMatch()
                } label: {
                    Image(systemName: "chevron.up")
                        .font(.body.weight(.medium))
                        .frame(width: DesignTokens.targetTouch, height: DesignTokens.targetTouch)
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .foregroundStyle(findHasMatches ? ToolrollTheme.ink : ToolrollTheme.subtle)
                .disabled(!findHasMatches)
                .accessibilityLabel("Previous match")
                .accessibilityIdentifier("terminal.find.prev")

                Button {
                    surfaceController.nextMatch()
                } label: {
                    Image(systemName: "chevron.down")
                        .font(.body.weight(.medium))
                        .frame(width: DesignTokens.targetTouch, height: DesignTokens.targetTouch)
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .foregroundStyle(findHasMatches ? ToolrollTheme.ink : ToolrollTheme.subtle)
                .disabled(!findHasMatches)
                .accessibilityLabel("Next match")
                .accessibilityIdentifier("terminal.find.next")
            }
            .padding(.leading, 16)
            .padding(.trailing, 6)
            .frame(minHeight: DesignTokens.targetTouch)

            Divider().overlay(ToolrollTheme.hairline)
        }
        .background(surfaceBackground)
    }

    private var findHasMatches: Bool {
        guard let total = surfaceController.searchTotal else { return false }
        return total > 0
    }

    private var findCountLabel: String {
        guard let total = surfaceController.searchTotal else { return "" }
        if total == 0 { return "No matches" }
        if let selected = surfaceController.searchSelected {
            return "\(selected + 1) of \(total)"
        }
        return "\(total) matches"
    }

    private func openFind() {
        restoreFocusAfterFind = keyboardUp
        surfaceController.beginFind()
        DispatchQueue.main.async {
            findFieldFocused = true
        }
    }

    private func closeFind() {
        findFieldFocused = false
        surfaceController.endFind(restoreFocus: restoreFocusAfterFind && isWriting)
    }

    // MARK: - Bottom Status Bar (design.md §3B & §3G)

    private struct BottomStatusModel: Equatable {
        let message: String
        let actionTitle: String?
        let actionID: String
        let actionKind: ActionKind

        enum ActionKind: Equatable {
            case takeControl
            case reviewOutput
            case newShell
            case back
        }
    }

    private func bottomStatusModel(for session: InteractiveTerminalSession) -> BottomStatusModel? {
        switch session.connectionState {
        case .connecting, .reconnecting:
            return nil
        case .inputStopped:
            return BottomStatusModel(
                message: "Input stopped.",
                actionTitle: "Review",
                actionID: "terminal.reviewOutput",
                actionKind: .reviewOutput
            )
        case .inputLocked:
            return BottomStatusModel(
                message: "Input locked",
                actionTitle: session.canControl ? "Take control" : nil,
                actionID: "terminal.takeControl",
                actionKind: .takeControl
            )
        case .ended:
            let eligible = store.startProjects.contains { $0.id == session.projectID }
            let message = session.endedMessage() ?? "Terminal ended"
            return BottomStatusModel(
                message: message,
                actionTitle: eligible ? "New shell" : "Back",
                actionID: eligible ? "terminal.ended.newShell" : "terminal.ended.back",
                actionKind: eligible ? .newShell : .back
            )
        case .connected:
            if session.owner.isThisDevice { return nil }
            if !session.canControl {
                return BottomStatusModel(
                    message: "Read-only",
                    actionTitle: nil,
                    actionID: "terminal.readOnly",
                    actionKind: .back
                )
            }
            let message = session.owner.isAnotherDevice ? "Another device has control." : "Read-only"
            return BottomStatusModel(
                message: message,
                actionTitle: "Take control",
                actionID: "terminal.takeControl",
                actionKind: .takeControl
            )
        }
    }

    @ViewBuilder
    private func bottomStatusBarA(_ bar: BottomStatusModel) -> some View {
        VStack(spacing: 0) {
            Divider().overlay(ToolrollTheme.hairline)
            bottomStatusRowContent(bar)
                .padding(.horizontal, 16)
                .padding(.vertical, 4)
        }
        .background(ToolrollTheme.terminalBg)
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("terminal.statusBar")
    }

    @ViewBuilder
    private func bottomStatusBarB(_ bar: BottomStatusModel) -> some View {
        bottomStatusRowContent(bar)
            .padding(.horizontal, 16)
            .padding(.vertical, 6)
            .background(
                ToolrollTheme.surface,
                in: RoundedRectangle(cornerRadius: DesignTokens.radiusXl, style: .continuous)
            )
            .accessibilityElement(children: .contain)
            .accessibilityIdentifier("terminal.statusBar")
    }

    @ViewBuilder
    private func bottomStatusRowContent(_ bar: BottomStatusModel) -> some View {
        ViewThatFits(in: .horizontal) {
            HStack(spacing: 12) {
                Text(bar.message)
                    .font(.subheadline)
                    .foregroundStyle(ToolrollTheme.muted)
                    .lineLimit(1)
                    .fixedSize(horizontal: true, vertical: false)
                Spacer(minLength: 8)
                if let actionTitle = bar.actionTitle {
                    bottomActionButton(title: actionTitle, id: bar.actionID, kind: bar.actionKind)
                }
            }
            .frame(minHeight: DesignTokens.targetTouch)

            VStack(alignment: .leading, spacing: 2) {
                Text(bar.message)
                    .font(.subheadline)
                    .foregroundStyle(ToolrollTheme.muted)
                    .fixedSize(horizontal: false, vertical: true)
                    .padding(.top, 8)
                if let actionTitle = bar.actionTitle {
                    bottomActionButton(title: actionTitle, id: bar.actionID, kind: bar.actionKind)
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
        }
    }

    @ViewBuilder
    private func bottomActionButton(title: String, id: String, kind: BottomStatusModel.ActionKind) -> some View {
        Button {
            handleBottomAction(kind)
        } label: {
            Text(title)
                .font(.subheadline.weight(.semibold))
                .foregroundStyle(appearance.tintText)
                .frame(minHeight: DesignTokens.targetTouch)
                .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityIdentifier(id)
    }

    private func handleBottomAction(_ kind: BottomStatusModel.ActionKind) {
        switch kind {
        case .takeControl:
            showTakeControl = true
        case .reviewOutput:
            if store.demoMode { store.acknowledgeInputStopped(sessionID: sessionID) }
            surfaceController.reviewed()
        case .newShell:
            showNewShell = true
        case .back:
            dismiss()
        }
    }

    // MARK: - Helpers

    private func makeNewShellTarget(from session: InteractiveTerminalSession) -> NewShellTarget {
        let project = TerminalProjectOption(id: session.projectID, name: session.projectName,
            commitShort: session.commitShort, commitFull: session.commitFull)
        if let taskID = session.taskID, let taskTitle = session.taskTitle, let run = session.runNumber {
            return .task(
                macName: session.macName,
                project: project,
                taskID: taskID,
                taskTitle: taskTitle,
                runNumber: run,
                commitShort: session.commitShort,
                commitFull: session.commitFull,
                commitIsResult: session.commitIsResult
            )
        }
        return .project(project, macName: session.macName)
    }

    private func configureControllerCallbacks() {
        surfaceController.onFind = { openFind() }
        surfaceController.onFontOffsetChange = { newOffset in
            store.fontOffset = newOffset
        }
    }
}

// MARK: - Take Control Sheet (design.md §3F)

struct TakeControlSheet: View {
    let session: InteractiveTerminalSession
    let onConfirm: () -> Void

    @Environment(\.dismiss) private var dismiss
    @Environment(\.toolrollAppearance) private var appearance
    @State private var height: CGFloat = 390
    @State private var submitting = false

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 16) {
                Text("Take control?")
                    .font(.headline)
                    .foregroundStyle(ToolrollTheme.ink)
                    .frame(maxWidth: .infinity, alignment: .center)
                    .accessibilityAddTraits(.isHeader)

                VStack(spacing: 0) {
                    sheetFactRow("Mac", session.macName)
                    rowSeparator
                    sheetFactRow("Project", session.projectName)
                    rowSeparator
                    sheetFactRow("Terminal", session.title)
                    if let taskTitle = session.taskTitle {
                        rowSeparator
                        sheetFactRow("Task", taskTitle)
                    }
                    if let run = session.runNumber {
                        rowSeparator
                        sheetFactRow("Run", "\(run)")
                    }
                    if session.owner.isAnotherDevice {
                        rowSeparator
                        sheetFactRow("Control", session.owner.detailsLabel)
                    }
                }
                .background(
                    ToolrollTheme.surface,
                    in: RoundedRectangle(cornerRadius: DesignTokens.radiusCard, style: .continuous)
                )

                VStack(alignment: .leading, spacing: 8) {
                    if session.owner.isAnotherDevice {
                        Text("The other device will lose control.")
                            .font(.subheadline)
                            .foregroundStyle(ToolrollTheme.ink)
                            .fixedSize(horizontal: false, vertical: true)
                    }
                    Text("Commands can access files and services on \(session.macName).")
                        .font(.footnote)
                        .foregroundStyle(ToolrollTheme.muted)
                        .fixedSize(horizontal: false, vertical: true)
                    Text("Input locks after 5 minutes or 1 minute of inactivity.")
                        .font(.footnote)
                        .foregroundStyle(ToolrollTheme.muted)
                        .fixedSize(horizontal: false, vertical: true)
                }
                .padding(.horizontal, 4)

                sheetActionBar(
                    primaryTitle: "Take control",
                    primaryID: "terminal.takeControl.confirm",
                    submitting: submitting,
                    submittingTitle: nil,
                    onCancel: { dismiss() },
                    onPrimary: {
                        guard !submitting else { return }
                        submitting = true
                        onConfirm()
                    }
                )
            }
            .padding(.horizontal, 20)
            .padding(.top, 20)
            .padding(.bottom, 16)
            .onGeometryChange(for: CGFloat.self) { ceil($0.size.height) } action: {
                if $0 > 0 { height = $0 }
            }
        }
        .scrollBounceBehavior(.basedOnSize)
        .background(ToolrollTheme.paper.ignoresSafeArea())
        .presentationBackground(ToolrollTheme.paper)
        .presentationDetents([.height(height), .large])
        .presentationDragIndicator(.visible)
    }

    private var rowSeparator: some View {
        Divider().overlay(ToolrollTheme.hairline).padding(.leading, 16)
    }
}

// MARK: - New Shell Sheet (design.md §3A & §3F)

struct NewShellSheet: View {
    @Bindable var store: PhoneTerminalStore
    let fixedTarget: NewShellTarget?
    let onStarted: (InteractiveTerminalSession) -> Void

    @Environment(\.dismiss) private var dismiss

    var body: some View {
        NavigationStack {
            if let fixedTarget {
                TerminalDecision(store: store, target: fixedTarget) { if let item = $0 { onStarted(item) } }
            } else {
                ScrollView {
                    VStack(alignment: .leading, spacing: 8) {
                        Text("Project")
                            .font(.footnote.weight(.semibold))
                            .foregroundStyle(ToolrollTheme.muted)
                            .padding(.horizontal, 16)
                        VStack(spacing: 0) {
                            ForEach(Array(store.startProjects.enumerated()), id: \.element.id) { idx, project in
                                if idx > 0 {
                                    Divider().overlay(ToolrollTheme.hairline).padding(.leading, 16)
                                }
                                NavigationLink(value: NewShellTarget.project(project, macName: store.macName)) {
                                    HStack {
                                        Text(project.name)
                                            .font(.body)
                                            .foregroundStyle(ToolrollTheme.ink)
                                        Spacer()
                                        Image(systemName: "chevron.right")
                                            .font(.footnote.weight(.semibold))
                                            .foregroundStyle(ToolrollTheme.subtle)
                                            .accessibilityHidden(true)
                                    }
                                    .padding(.horizontal, 16)
                                    .frame(minHeight: DesignTokens.targetTouch)
                                    .contentShape(Rectangle())
                                }
                                .buttonStyle(.plain)
                                .accessibilityIdentifier("newShell.project.\(project.name)")
                            }
                        }
                        .background(
                            ToolrollTheme.surface,
                            in: RoundedRectangle(cornerRadius: DesignTokens.radiusCard, style: .continuous)
                        )
                    }
                    .padding(.horizontal, 16)
                    .padding(.top, 12)
                    .padding(.bottom, 20)
                }
                .scrollBounceBehavior(.basedOnSize)
                .background(ToolrollTheme.paper.ignoresSafeArea())
                .phoneTitle("New shell")
                .navigationBarTitleDisplayMode(.inline)
                .toolbar {
                    ToolbarItem(placement: .cancellationAction) {
                        Button("Cancel") { dismiss() }
                    }
                }
                .navigationDestination(for: NewShellTarget.self) { target in
                    TerminalDecision(store: store, target: target) { if let item = $0 { onStarted(item) } }
                }
            }
        }
        .presentationBackground(ToolrollTheme.paper)
        .presentationDetents(fixedTarget == nil ? [.height(260), .medium, .large] : [.height(510), .large])
        .presentationDragIndicator(.visible)
    }
}

/// The only path from a live review to the system passkey UI. Demo fixtures have no connection.
private struct TerminalDecision: View {
    @Bindable var store: PhoneTerminalStore
    var session: InteractiveTerminalSession?
    var target: NewShellTarget?
    let finish: (InteractiveTerminalSession?) -> Void
    @Environment(\.dismiss) private var dismiss
    @Environment(\.toolrollAppearance) private var appearance
    @State private var context: TerminalReviewContext?
    @State private var issue: String?
    @State private var action = "Review again"
    @State private var attempt = UUID()
    @State private var busy = false
    @State private var submission: Task<Void, Never>?
    @State private var settings = false

    var body: some View {
        Group {
            if let issue {
                VStack(spacing: 12) {
                    Text(issue)
                        .font(.headline)
                        .foregroundStyle(ToolrollTheme.ink)
                        .multilineTextAlignment(.center)
                    Button {
                        switch action {
                        case "Back", "View terminals": dismiss()
                        case "Set up passkey": settings = true
                        default: self.issue = nil; context = nil; attempt = UUID()
                        }
                    } label: {
                        Text(action)
                            .font(.body.weight(.semibold))
                            .foregroundStyle(appearance.tintText)
                            .frame(minHeight: DesignTokens.targetTouch)
                            .padding(.horizontal, 16)
                            .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                }
                .padding(.horizontal, 32)
                .frame(maxWidth: .infinity, maxHeight: .infinity)
                .background(ToolrollTheme.paper.ignoresSafeArea())
                .presentationBackground(ToolrollTheme.paper)
                .presentationDetents([.height(260), .medium])
                .presentationDragIndicator(.visible)
            } else if let target, context != nil || store.demoMode {
                NewShellReviewView(target: context.map { target.reviewed($0.review.scope) } ?? target,
                    showsCancelInBar: false, onCancel: { dismiss() }, onStart: submit)
            } else if let session, context != nil || store.demoMode {
                TakeControlSheet(session: context.map { reviewedSession(session, $0.review.scope) } ?? session, onConfirm: submit)
            } else {
                ProgressView(store.pendingStart == nil ? "Connecting…" : "Checking whether the shell started…")
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
                    .padding()
                    .background(ToolrollTheme.paper.ignoresSafeArea())
                    .presentationBackground(ToolrollTheme.paper)
                    .presentationDetents([.height(390), .large])
                    .presentationDragIndicator(.visible)
            }
        }
        .interactiveDismissDisabled(busy)
        .navigationBarBackButtonHidden(busy)
        .sheet(isPresented: $settings, onDismiss: {
            issue = nil
            context = nil
            attempt = UUID()
        }) {
            if let app = store.app { SettingsView(appState: app, terminalSetup: true) }
        }
        .task(id: attempt) {
            guard !store.demoMode else { return }
            do {
                if target != nil, store.pendingStart != nil {
                    let existing = try await store.reconcile()
                    try Task.checkCancellation()
                    finish(existing)
                    return
                }
                context = try await store.prepare(target, session: session)
            } catch { handle(error) }
        }
        .onDisappear { submission?.cancel() }
    }

    private func reviewedSession(_ session: InteractiveTerminalSession, _ scope: PhoneTerminalReview.Scope) -> InteractiveTerminalSession {
        var copy = session
        copy.macName = scope.machine
        copy.owner = scope.occupied == true ? .anotherDevice(name: nil) : .none
        return copy
    }

    private func submit() {
        guard !busy else { return }
        busy = true
        if store.demoMode {
            if let target { finish(store.startDemoShell(target: target)) }
            else if let session { store.takeControl(sessionID: session.id); finish(nil) }
            return
        }
        guard let context else { busy = false; return }
        submission = Task {
            defer { busy = false }
            do { finish(try await store.approve(context)) }
            catch { handle(error) }
        }
    }

    private func handle(_ error: Error) {
        if error is CancellationError { dismiss(); return }
        action = "Review again"
        if case ShellStartError.failed = error {
            issue = "The shell didn’t start."
            return
        }
        if case TerminalFailure.unknown = error {
            issue = "Couldn’t confirm the start."
            action = "View terminals"
            return
        }
        switch (error as? CompanionRPCError)?.code {
        case "passkey_required": issue = "Set up a passkey to type."; action = "Set up passkey"
        case "passkey_failed": issue = "Couldn’t verify your passkey."; action = "Try again"
        case "local_confirmation": issue = "Start this shell on Mac"; action = "Back"
        case "commit_changed": issue = "The starting commit changed."
        case "control_changed": issue = "Control changed."
        case "running_limit": issue = "Close a terminal on \(store.macName) first."; action = "View terminals"
        case "kept_limit": issue = "Remove an ended terminal on \(store.macName) first."; action = "View terminals"
        case "not_found":
            issue = target?.taskID != nil ? "No saved commit" : "Terminal unavailable"
            action = "Back"
        default:
            if case TerminalFailure.controlChanged = error { issue = "Control changed." }
            else if case TerminalFailure.unavailable = error { issue = "Terminal unavailable"; action = "View terminals" }
            else if error is CompanionConnectionError { issue = "Can’t reach \(store.macName)"; action = "Retry" }
            else { issue = busy ? "Couldn’t verify your passkey." : (target == nil ? "Couldn’t take control." : "Couldn’t start the shell.") }
        }
    }
}

private struct NewShellReviewView: View {
    let target: NewShellTarget
    let showsCancelInBar: Bool
    let onCancel: () -> Void
    let onStart: () -> Void

    @State private var showFullCommit = false
    @State private var starting = false

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 16) {
                VStack(spacing: 0) {
                    sheetFactRow("Mac", target.macName)
                    rowSeparator
                    sheetFactRow("Project", target.project.name)
                    if let taskTitle = target.taskTitle {
                        rowSeparator
                        sheetFactRow("Task", taskTitle)
                    }
                    if let run = target.runNumber {
                        rowSeparator
                        sheetFactRow("Run", "\(run)")
                    }
                    rowSeparator
                    sheetFactRow(target.commitLabel, target.commitShort, monospaced: true)
                    rowSeparator
                    DisclosureGroup(isExpanded: $showFullCommit) {
                        Text(target.commitFull)
                            .font(.footnote.monospaced())
                            .foregroundStyle(ToolrollTheme.muted)
                            .textSelection(.enabled)
                            .frame(maxWidth: .infinity, alignment: .leading)
                            .padding(.top, 6)
                            .padding(.bottom, 2)
                    } label: {
                        Text("Details")
                            .font(.subheadline)
                            .foregroundStyle(ToolrollTheme.muted)
                    }
                    .tint(ToolrollTheme.muted)
                    .padding(.horizontal, 16)
                    .padding(.vertical, 10)
                }
                .background(
                    ToolrollTheme.surface,
                    in: RoundedRectangle(cornerRadius: DesignTokens.radiusCard, style: .continuous)
                )

                VStack(alignment: .leading, spacing: 8) {
                    Text(target.copyExplanation)
                        .font(.subheadline)
                        .foregroundStyle(ToolrollTheme.ink)
                        .fixedSize(horizontal: false, vertical: true)
                    Text("Commands can access files and services on \(target.macName).")
                        .font(.footnote)
                        .foregroundStyle(ToolrollTheme.muted)
                        .fixedSize(horizontal: false, vertical: true)
                    Text("Input locks after 5 minutes or 1 minute of inactivity.")
                        .font(.footnote)
                        .foregroundStyle(ToolrollTheme.muted)
                        .fixedSize(horizontal: false, vertical: true)
                }
                .padding(.horizontal, 4)

                sheetActionBar(
                    primaryTitle: "Start shell",
                    primaryID: "terminal.newShell.start",
                    submitting: starting,
                    submittingTitle: "Starting shell…",
                    onCancel: onCancel,
                    onPrimary: {
                        guard !starting else { return }
                        starting = true
                        onStart()
                    }
                )
            }
            .padding(.horizontal, 20)
            .padding(.top, 12)
            .padding(.bottom, 20)
        }
        .scrollBounceBehavior(.basedOnSize)
        .background(ToolrollTheme.paper.ignoresSafeArea())
        .phoneTitle("New shell")
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            if showsCancelInBar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Cancel", action: onCancel)
                }
            }
        }
    }

    private var rowSeparator: some View {
        Divider().overlay(ToolrollTheme.hairline).padding(.leading, 16)
    }
}

// MARK: - Details Sheet (design.md §3B)

struct TerminalDetailsSheet: View {
    let session: InteractiveTerminalSession
    let columns: Int
    let rows: Int

    @Environment(\.dismiss) private var dismiss
    @State private var height: CGFloat = 540

    private var formattedLocksAt: String? {
        guard let locksAt = session.owner.locksAt else { return nil }
        return locksAt.formatted(date: .omitted, time: .shortened)
    }

    var body: some View {
        NavigationStack {
            ScrollView {
                VStack(spacing: 16) {
                    VStack(spacing: 0) {
                        detailRow("Mac", session.macName)
                        rowSeparator
                        detailRow("Project", session.projectName)
                        rowSeparator
                        detailRow("Terminal", session.title)
                        rowSeparator
                        detailRow("Branch", session.branch, monospaced: true)
                        if let taskTitle = session.taskTitle {
                            rowSeparator
                            detailRow("Task", taskTitle)
                        }
                        if let run = session.runNumber {
                            rowSeparator
                            detailRow("Run", "\(run)")
                        }
                    }
                    .background(
                        ToolrollTheme.surface,
                        in: RoundedRectangle(cornerRadius: DesignTokens.radiusCard, style: .continuous)
                    )

                    if session.shortened {
                        Text("Earlier output unavailable")
                            .font(.footnote)
                            .foregroundStyle(ToolrollTheme.muted)
                            .frame(maxWidth: .infinity, alignment: .leading)
                            .padding(.horizontal, 16)
                    }
                    VStack(spacing: 0) {
                        detailRow("Screen size", "\(columns) columns, \(rows) rows")
                        rowSeparator
                        detailRow("Control", session.owner.detailsLabel)
                        if let locksAt = formattedLocksAt {
                            rowSeparator
                            detailRow("Locks at", locksAt)
                        }
                    }
                    .background(
                        ToolrollTheme.surface,
                        in: RoundedRectangle(cornerRadius: DesignTokens.radiusCard, style: .continuous)
                    )
                }
                .padding(.horizontal, 16)
                .padding(.top, 8)
                .padding(.bottom, 20)
                .onGeometryChange(for: CGFloat.self) { ceil($0.size.height) + 72 } action: {
                    if $0 > 200 { height = $0 }
                }
            }
            .scrollBounceBehavior(.basedOnSize)
            .background(ToolrollTheme.paper.ignoresSafeArea())
            .phoneTitle("Details")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .confirmationAction) {
                    Button("Done") { dismiss() }
                }
            }
        }
        .presentationBackground(ToolrollTheme.paper)
        .presentationDetents([.height(height), .large])
        .presentationDragIndicator(.visible)
    }

    private var rowSeparator: some View {
        Divider().overlay(ToolrollTheme.hairline).padding(.leading, 16)
    }

    @ViewBuilder
    private func detailRow(_ label: String, _ value: String, monospaced: Bool = false) -> some View {
        ViewThatFits(in: .horizontal) {
            HStack(alignment: .firstTextBaseline, spacing: 12) {
                Text(label)
                    .font(.body)
                    .foregroundStyle(ToolrollTheme.muted)
                    .fixedSize(horizontal: true, vertical: false)
                Spacer(minLength: 12)
                Text(value)
                    .font(monospaced ? .footnote.monospaced() : .body)
                    .foregroundStyle(ToolrollTheme.ink)
                    .multilineTextAlignment(.trailing)
                    .textSelection(.enabled)
            }
            VStack(alignment: .leading, spacing: 4) {
                Text(label)
                    .font(.footnote)
                    .foregroundStyle(ToolrollTheme.muted)
                Text(value)
                    .font(monospaced ? .footnote.monospaced() : .body)
                    .foregroundStyle(ToolrollTheme.ink)
                    .textSelection(.enabled)
            }
        }
        .padding(.horizontal, 16)
        .padding(.vertical, 11)
        .frame(maxWidth: .infinity, alignment: .leading)
        .accessibilityElement(children: .combine)
    }
}

// MARK: - Text Size Sheet (design.md §3E)

struct TerminalTextSizeSheet: View {
    @Bindable var store: PhoneTerminalStore
    let scaledDefault: CGFloat
    let onApply: (Int) -> Void

    @Environment(\.dismiss) private var dismiss
    @Environment(\.toolrollAppearance) private var appearance
    @State private var height: CGFloat = 230

    private var currentPointSize: Int {
        store.effectivePointSize(scaledDefault: scaledDefault)
    }

    var body: some View {
        NavigationStack {
            VStack(spacing: 12) {
                VStack(spacing: 0) {
                    HStack(spacing: 0) {
                        Button {
                            store.fontOffset -= 1
                            onApply(store.effectivePointSize(scaledDefault: scaledDefault))
                        } label: {
                            Text("Smaller")
                                .font(.body)
                                .foregroundStyle(store.canDecreaseFont(scaledDefault: scaledDefault) ? appearance.tintText : ToolrollTheme.subtle)
                                .frame(maxWidth: .infinity, minHeight: DesignTokens.targetTouch, alignment: .leading)
                                .contentShape(Rectangle())
                        }
                        .buttonStyle(.plain)
                        .disabled(!store.canDecreaseFont(scaledDefault: scaledDefault))
                        .accessibilityIdentifier("terminal.textSize.smaller")

                        Text("\(currentPointSize) pt")
                            .font(.body.weight(.semibold).monospacedDigit())
                            .foregroundStyle(ToolrollTheme.ink)
                            .fixedSize()
                            .accessibilityIdentifier("terminal.textSize.value")

                        Button {
                            store.fontOffset += 1
                            onApply(store.effectivePointSize(scaledDefault: scaledDefault))
                        } label: {
                            Text("Larger")
                                .font(.body)
                                .foregroundStyle(store.canIncreaseFont() ? appearance.tintText : ToolrollTheme.subtle)
                                .frame(maxWidth: .infinity, minHeight: DesignTokens.targetTouch, alignment: .trailing)
                                .contentShape(Rectangle())
                        }
                        .buttonStyle(.plain)
                        .disabled(!store.canIncreaseFont())
                        .accessibilityIdentifier("terminal.textSize.larger")
                    }
                    .padding(.horizontal, 16)
                    .padding(.vertical, 4)

                    Divider().overlay(ToolrollTheme.hairline).padding(.leading, 16)

                    Button {
                        store.fontOffset = 0
                        onApply(store.effectivePointSize(scaledDefault: scaledDefault))
                    } label: {
                        Text("Use default")
                            .font(.body)
                            .foregroundStyle(store.fontOffset != 0 ? appearance.tintText : ToolrollTheme.subtle)
                            .frame(maxWidth: .infinity, minHeight: DesignTokens.targetTouch, alignment: .leading)
                            .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .disabled(store.fontOffset == 0)
                    .padding(.horizontal, 16)
                    .padding(.vertical, 4)
                    .accessibilityIdentifier("terminal.textSize.default")
                }
                .background(
                    ToolrollTheme.surface,
                    in: RoundedRectangle(cornerRadius: DesignTokens.radiusCard, style: .continuous)
                )
                .padding(.horizontal, 16)
                .padding(.top, 8)
                .padding(.bottom, 16)
            }
            .onGeometryChange(for: CGFloat.self) { ceil($0.size.height) + 64 } action: {
                if $0 > 120 { height = $0 }
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .top)
            .background(ToolrollTheme.paper.ignoresSafeArea())
            .phoneTitle("Text size")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .confirmationAction) {
                    Button("Done") { dismiss() }
                }
            }
        }
        .presentationBackground(ToolrollTheme.paper)
        .presentationDetents([.height(height), .medium])
        .presentationDragIndicator(.visible)
    }
}

// MARK: - Paste Review Sheet (design.md §3D)

struct TerminalPasteReviewSheet: View {
    let text: String
    let onPaste: () -> Void

    @Environment(\.dismiss) private var dismiss
    @Environment(\.toolrollAppearance) private var appearance

    private var hasTrailingReturn: Bool {
        text.last?.isNewline == true
    }

    private var displayLines: [String] {
        text.replacingOccurrences(of: "\r\n", with: "\n")
            .replacingOccurrences(of: "\r", with: "\n")
            .replacingOccurrences(of: "\u{2028}", with: "↵\n")
            .replacingOccurrences(of: "\u{2029}", with: "¶\n")
            .split(separator: "\n", omittingEmptySubsequences: false)
            .map { $0.replacingOccurrences(of: "\t", with: "⇥") }
    }

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 14) {
                Text("Paste into terminal?")
                    .font(.headline)
                    .foregroundStyle(ToolrollTheme.ink)
                    .frame(maxWidth: .infinity, alignment: .center)

                Text("Line breaks or control characters can run commands.")
                    .font(.subheadline)
                    .foregroundStyle(ToolrollTheme.muted)
                    .fixedSize(horizontal: false, vertical: true)

                ScrollView {
                    VStack(alignment: .leading, spacing: 4) {
                        let lines = displayLines
                        ForEach(Array(lines.enumerated()), id: \.offset) { idx, line in
                            HStack(spacing: 6) {
                                Text(line.isEmpty && idx == lines.count - 1 && hasTrailingReturn ? "Return" : line)
                                    .font(.footnote.monospaced())
                                    .foregroundStyle(
                                        line.isEmpty && idx == lines.count - 1 && hasTrailingReturn
                                            ? ToolrollTheme.muted
                                            : ToolrollTheme.ink
                                    )
                            }
                            .frame(maxWidth: .infinity, alignment: .leading)
                        }
                    }
                    .padding(12)
                }
                .frame(maxHeight: 180)
                .background(
                    ToolrollTheme.subtleFill,
                    in: RoundedRectangle(cornerRadius: DesignTokens.radiusMd, style: .continuous)
                )

                HStack {
                    Button { dismiss() } label: {
                        Text("Cancel")
                            .font(.body)
                            .foregroundStyle(ToolrollTheme.muted)
                            .frame(minHeight: DesignTokens.targetTouch)
                            .padding(.trailing, 12)
                            .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    Spacer()
                    Button { onPaste() } label: {
                        Text("Paste")
                            .font(.body.weight(.semibold))
                            .foregroundStyle(appearance.tintText)
                            .frame(minHeight: DesignTokens.targetTouch)
                            .padding(.leading, 12)
                            .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                }
            }
            .padding(20)
        }
        .background(ToolrollTheme.paper.ignoresSafeArea())
        .presentationBackground(ToolrollTheme.paper)
        .presentationDetents([.medium, .large])
        .presentationDragIndicator(.visible)
    }
}

// MARK: - Shared Sheet Helpers

@ViewBuilder
private func sheetFactRow(_ label: String, _ value: String, monospaced: Bool = false) -> some View {
    HStack(alignment: .firstTextBaseline, spacing: 12) {
        Text(label)
            .font(.subheadline)
            .foregroundStyle(ToolrollTheme.muted)
            .fixedSize(horizontal: true, vertical: false)
        Spacer(minLength: 12)
        Text(value)
            .font(monospaced ? .footnote.monospaced() : .subheadline)
            .foregroundStyle(ToolrollTheme.ink)
            .multilineTextAlignment(.trailing)
    }
    .padding(.horizontal, 16)
    .padding(.vertical, 11)
    .accessibilityElement(children: .combine)
}

@MainActor
@ViewBuilder
private func sheetActionBar(
    primaryTitle: String,
    primaryID: String,
    submitting: Bool,
    submittingTitle: String?,
    onCancel: @escaping () -> Void,
    onPrimary: @escaping () -> Void
) -> some View {
    SheetActionBarView(
        primaryTitle: primaryTitle,
        primaryID: primaryID,
        submitting: submitting,
        submittingTitle: submittingTitle,
        onCancel: onCancel,
        onPrimary: onPrimary
    )
}

private struct SheetActionBarView: View {
    let primaryTitle: String
    let primaryID: String
    let submitting: Bool
    let submittingTitle: String?
    let onCancel: () -> Void
    let onPrimary: () -> Void

    @Environment(\.toolrollAppearance) private var appearance

    var body: some View {
        HStack {
            Button(action: onCancel) {
                Text("Cancel")
                    .font(.body)
                    .foregroundStyle(ToolrollTheme.muted)
                    .frame(minHeight: DesignTokens.targetTouch)
                    .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .disabled(submitting)

            Spacer(minLength: 16)

            if submitting, let submittingTitle {
                HStack(spacing: 8) {
                    ProgressView()
                    Text(submittingTitle)
                        .font(.body.weight(.semibold))
                        .foregroundStyle(ToolrollTheme.muted)
                }
                .frame(minHeight: DesignTokens.targetTouch)
            } else {
                Button(action: onPrimary) {
                    Label(primaryTitle, systemImage: "faceid")
                        .font(.body.weight(.semibold))
                        .foregroundStyle(submitting ? ToolrollTheme.subtle : appearance.tintText)
                        .frame(minHeight: DesignTokens.targetTouch)
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .disabled(submitting)
                .accessibilityIdentifier(primaryID)
            }
        }
        .padding(.horizontal, 4)
        .padding(.top, 4)
    }
}

/// Rex-style session switcher attached to the terminal navigation bar title when multiple terminals are open.
private struct TerminalSessionSwitcherMenu: ViewModifier {
    let enabled: Bool
    let sessions: [InteractiveTerminalSession]
    let currentID: String
    let canStartNew: Bool
    let onSelect: (String) -> Void
    let onNewShell: () -> Void
    let onAllTerminals: () -> Void

    func body(content: Content) -> some View {
        if enabled && (sessions.count > 1 || canStartNew) {
            content.toolbarTitleMenu {
                if !sessions.isEmpty {
                    Section("Open terminals") {
                        ForEach(sessions) { session in
                            Button {
                                onSelect(session.id)
                            } label: {
                                if session.id == currentID {
                                    Label("\(session.title) · \(session.projectName)", systemImage: "checkmark")
                                } else {
                                    Text("\(session.title) · \(session.projectName)")
                                }
                            }
                        }
                    }
                }
                Section {
                    if canStartNew {
                        Button("New shell", systemImage: "plus", action: onNewShell)
                    }
                    Button("All terminals", systemImage: "list.bullet", action: onAllTerminals)
                }
            }
        } else {
            content
        }
    }
}
