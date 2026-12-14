import SwiftUI
import ToolrollSharedUI

/// Main interactive terminal screen — Direction A (full-width grid) and Direction B (inset workspace comparison).
struct InteractiveTerminalScreen: View {
    @Bindable var store: DemoTerminalStore
    let sessionID: String
    let direction: TerminalVisualDirection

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
    @State private var shouldAutoFocus = false
    @State private var restoreFocusAfterFind = false
    @FocusState private var findFieldFocused: Bool

    #if DEBUG
    @State private var demoEcho: DemoLocalEchoResponder?
    #endif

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
        guard let session else { return "Terminal" }
        return direction == .insetWorkspace ? session.projectName : session.title
    }

    private var navSubtitleText: String? {
        guard let session else { return nil }
        if surfaceController.pinchingPointSize != nil { return nil }
        // Collapse subtitle in landscape (design.md §3B).
        if isLandscape && !session.connectionState.showsReconnectingSubtitle && !session.connectionState.showsConnectingSubtitle {
            return nil
        }
        if session.connectionState.showsConnectingSubtitle { return "Connecting…" }
        if session.connectionState.showsReconnectingSubtitle { return "Reconnecting…" }
        return direction == .insetWorkspace ? session.title : session.projectName
    }

    var body: some View {
        Group {
            if let session {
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
                    Button("Back") { dismiss() }
                        .buttonStyle(.plain)
                        .font(.body.weight(.semibold))
                        .foregroundStyle(appearance.signalText)
                        .frame(minHeight: DesignTokens.targetTouch)
                }
                .frame(maxWidth: .infinity, maxHeight: .infinity)
                .background(ToolrollTheme.paper.ignoresSafeArea())
            }
        }
        .navigationTitle(navTitleText)
        .navigationBarTitleDisplayMode(.inline)
        .modifier(TerminalNavSubtitle(text: navSubtitleText))
        .toolbar(surfaceController.isFinding ? .hidden : .visible, for: .navigationBar)
        .toolbar(.hidden, for: .tabBar)
        .toolbar {
            if let session, !surfaceController.isFinding {
                terminalToolbar(session)
            }
        }
        .sheet(isPresented: $showTakeControl) {
            if let session {
                TakeControlSheet(session: session) {
                    showTakeControl = false
                    shouldAutoFocus = true
                    store.takeControl(sessionID: session.id)
                    DispatchQueue.main.asyncAfter(deadline: .now() + 0.08) {
                        surfaceController.focusKeyboard()
                    }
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
            set: { if !$0 { surfaceController.pendingPastePreview = nil } }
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
            if session?.owner.isThisDevice == true {
                shouldAutoFocus = true
            }
        }
        .onDisappear {
            // Releasing back from the screen drops write ownership (design.md §2).
            if !showTakeControl && !showDetails && !showTextSize && !showNewShell {
                surfaceController.hideKeyboard()
                store.releaseControl(sessionID: sessionID)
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
                findBar(surfaceBackground: DesignTokens.surfaceWindow)
            }
            terminalCanvas(session)
                .background(DesignTokens.surfaceCell)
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
        .background(DesignTokens.surfaceWindow.ignoresSafeArea())
        .ignoresSafeArea(surfaceController.isFinding ? [] : .keyboard, edges: .bottom)
        .animation(reduceMotion ? nil : .spring(duration: 0.30, bounce: 0), value: isWriting)
    }

    // MARK: - Terminal Canvas

    @ViewBuilder
    private func terminalCanvas(_ session: InteractiveTerminalSession) -> some View {
        if surfaceController.surfaceFailed {
            VStack(spacing: 12) {
                Text("Can’t display this terminal.")
                    .font(.headline)
                    .foregroundStyle(ToolrollTheme.ink)
                Button("Back") { dismiss() }
                    .buttonStyle(.plain)
                    .font(.body.weight(.semibold))
                    .foregroundStyle(appearance.signalText)
                    .frame(minHeight: DesignTokens.targetTouch)
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity)
        } else {
            InteractiveTerminalSurface(
                sessionID: session.id,
                initialANSI: session.initialANSI,
                isAlternateScreen: session.isAlternateScreen,
                isWritable: isWriting,
                isConnecting: session.connectionState == .connecting,
                autoFocusWhenWritable: shouldAutoFocus,
                direction: direction,
                pointSize: effectivePointSize,
                scaledDefault: scaledDefaultPointSize,
                fontOffset: store.fontOffset,
                controller: surfaceController
            )
            .frame(maxWidth: .infinity, maxHeight: .infinity)
            .clipped()
        }
    }

    // MARK: - Toolbar & More Menu (design.md §3B)

    @ToolbarContentBuilder
    private func terminalToolbar(_ session: InteractiveTerminalSession) -> some ToolbarContent {
        let hideKeyboardInBar = keyboardUp && !isLandscape
        let latestInBar = surfaceController.isScrolledUp && !hideKeyboardInBar
        let findInBar = !hideKeyboardInBar && !latestInBar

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
                .disabled(session.isAlternateScreen)
                .keyboardShortcut("k", modifiers: .command)

                Button("Details", systemImage: "info.circle") {
                    showDetails = true
                }
                if isWriting {
                    Divider()
                    Button("Release control", systemImage: "lock") {
                        surfaceController.hideKeyboard()
                        store.releaseControl(sessionID: session.id)
                    }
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
                    DesignTokens.surfaceField,
                    in: RoundedRectangle(cornerRadius: DesignTokens.radiusMd, style: .continuous)
                )

                Button("Done") {
                    closeFind()
                }
                .buttonStyle(.plain)
                .font(.body.weight(.semibold))
                .foregroundStyle(appearance.signalText)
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
                message: "Input stopped. Check what arrived.",
                actionTitle: "Review output",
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
            let message = session.endedMessage() ?? "Terminal ended"
            return BottomStatusModel(
                message: message,
                actionTitle: session.canControl ? "New shell" : "Back",
                actionID: session.canControl ? "terminal.ended.newShell" : "terminal.ended.back",
                actionKind: session.canControl ? .newShell : .back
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
                DesignTokens.surfaceCell,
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
                .foregroundStyle(appearance.signalText)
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
            store.acknowledgeInputStopped(sessionID: sessionID)
            surfaceController.scrollToBottom()
        case .newShell:
            showNewShell = true
        case .back:
            dismiss()
        }
    }

    // MARK: - Helpers

    private func makeNewShellTarget(from session: InteractiveTerminalSession) -> NewShellTarget {
        let project = store.project(named: session.projectName)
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
        #if DEBUG
        if let session {
            let echo = DemoLocalEchoResponder(
                projectName: session.projectName,
                isAlternateScreen: session.isAlternateScreen
            )
            demoEcho = echo
            surfaceController.onUserInput = { [weak surfaceController] encoded in
                guard let surfaceController else { return }
                let response = echo.handleInput(encoded)
                if !response.isEmpty {
                    surfaceController.view?.feedLiveData(response)
                }
            }
        }
        #endif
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
                    rowSeparator
                    sheetFactRow("Branch", session.branch, monospaced: true)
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
                    DesignTokens.surfaceCell,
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
                        // Prototype stubs the system passkey verification step cleanly.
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
        .background(DesignTokens.surfaceWindow.ignoresSafeArea())
        .presentationBackground(DesignTokens.surfaceWindow)
        .presentationDetents([.height(height), .large])
        .presentationDragIndicator(.visible)
    }

    private var rowSeparator: some View {
        Divider().overlay(ToolrollTheme.hairline).padding(.leading, 16)
    }
}

// MARK: - New Shell Sheet (design.md §3A & §3F)

struct NewShellSheet: View {
    @Bindable var store: DemoTerminalStore
    let fixedTarget: NewShellTarget?
    let onStarted: (InteractiveTerminalSession) -> Void

    @Environment(\.dismiss) private var dismiss

    var body: some View {
        NavigationStack {
            if let fixedTarget {
                NewShellReviewView(
                    target: fixedTarget,
                    showsCancelInBar: false,
                    onCancel: { dismiss() },
                    onStart: {
                        let created = store.startNewShell(target: fixedTarget)
                        onStarted(created)
                    }
                )
            } else {
                ScrollView {
                    VStack(alignment: .leading, spacing: 8) {
                        Text("Project")
                            .font(.footnote.weight(.semibold))
                            .foregroundStyle(ToolrollTheme.muted)
                            .padding(.horizontal, 16)
                        VStack(spacing: 0) {
                            ForEach(Array(store.projects.enumerated()), id: \.element.id) { idx, project in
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
                            DesignTokens.surfaceCell,
                            in: RoundedRectangle(cornerRadius: DesignTokens.radiusCard, style: .continuous)
                        )
                    }
                    .padding(.horizontal, 16)
                    .padding(.top, 12)
                    .padding(.bottom, 20)
                }
                .scrollBounceBehavior(.basedOnSize)
                .background(DesignTokens.surfaceWindow.ignoresSafeArea())
                .navigationTitle("New shell")
                .navigationBarTitleDisplayMode(.inline)
                .toolbar {
                    ToolbarItem(placement: .cancellationAction) {
                        Button("Cancel") { dismiss() }
                    }
                }
                .navigationDestination(for: NewShellTarget.self) { target in
                    NewShellReviewView(
                        target: target,
                        showsCancelInBar: false,
                        onCancel: { dismiss() },
                        onStart: {
                            let created = store.startNewShell(target: target)
                            onStarted(created)
                        }
                    )
                }
            }
        }
        .presentationBackground(DesignTokens.surfaceWindow)
        .presentationDetents(fixedTarget == nil ? [.height(260), .medium, .large] : [.height(510), .large])
        .presentationDragIndicator(.visible)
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
                    DesignTokens.surfaceCell,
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
                        // Prototype stubs passkey verification, then creates and opens the demo shell.
                        DispatchQueue.main.asyncAfter(deadline: .now() + 0.15) {
                            onStart()
                        }
                    }
                )
            }
            .padding(.horizontal, 20)
            .padding(.top, 12)
            .padding(.bottom, 20)
        }
        .scrollBounceBehavior(.basedOnSize)
        .background(DesignTokens.surfaceWindow.ignoresSafeArea())
        .navigationTitle("New shell")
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
                        DesignTokens.surfaceCell,
                        in: RoundedRectangle(cornerRadius: DesignTokens.radiusCard, style: .continuous)
                    )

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
                        DesignTokens.surfaceCell,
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
            .background(DesignTokens.surfaceWindow.ignoresSafeArea())
            .navigationTitle("Details")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .confirmationAction) {
                    Button("Done") { dismiss() }
                }
            }
        }
        .presentationBackground(DesignTokens.surfaceWindow)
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
    @Bindable var store: DemoTerminalStore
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
                                .foregroundStyle(store.canDecreaseFont(scaledDefault: scaledDefault) ? appearance.signalText : ToolrollTheme.subtle)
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
                                .foregroundStyle(store.canIncreaseFont() ? appearance.signalText : ToolrollTheme.subtle)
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
                            .foregroundStyle(store.fontOffset != 0 ? appearance.signalText : ToolrollTheme.subtle)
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
                    DesignTokens.surfaceCell,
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
            .background(DesignTokens.surfaceWindow.ignoresSafeArea())
            .navigationTitle("Text size")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .confirmationAction) {
                    Button("Done") { dismiss() }
                }
            }
        }
        .presentationBackground(DesignTokens.surfaceWindow)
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
        text.hasSuffix("\n") || text.hasSuffix("\r")
    }

    private var displayLines: [String] {
        text.replacingOccurrences(of: "\r\n", with: "\n")
            .replacingOccurrences(of: "\r", with: "\n")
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
                        ForEach(Array(displayLines.enumerated()), id: \.offset) { idx, line in
                            HStack(spacing: 6) {
                                Text(line.isEmpty && idx == displayLines.count - 1 && hasTrailingReturn ? "Return" : line)
                                    .font(.footnote.monospaced())
                                    .foregroundStyle(
                                        line.isEmpty && idx == displayLines.count - 1 && hasTrailingReturn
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
                    DesignTokens.surfaceField,
                    in: RoundedRectangle(cornerRadius: DesignTokens.radiusMd, style: .continuous)
                )

                HStack {
                    Button("Cancel") { dismiss() }
                        .buttonStyle(.plain)
                        .font(.body)
                        .foregroundStyle(ToolrollTheme.muted)
                        .frame(minHeight: DesignTokens.targetTouch)
                    Spacer()
                    Button("Paste") { onPaste() }
                        .buttonStyle(.plain)
                        .font(.body.weight(.semibold))
                        .foregroundStyle(appearance.signalText)
                        .frame(minHeight: DesignTokens.targetTouch)
                }
            }
            .padding(20)
        }
        .background(DesignTokens.surfaceWindow.ignoresSafeArea())
        .presentationBackground(DesignTokens.surfaceWindow)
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
                        .foregroundStyle(submitting ? ToolrollTheme.subtle : appearance.signalText)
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
