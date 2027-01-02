import ToolrollCompanionCore
import CoreText
import GhosttyTerminal
import Observation
import SwiftUI
import ToolrollSharedUI
import UIKit

// MARK: - Surface Controller

@MainActor
@Observable
final class TerminalSurfaceController {
    var columns: Int = 49
    var rows: Int = 28
    var isScrolledUp: Bool = false
    var isKeyboardVisible: Bool = false
    var keyboardBottomPadding: CGFloat = 0
    var isFinding: Bool = false
    var searchNeedle: String = ""
    var searchSelected: Int?
    var searchTotal: Int?
    var pinchingPointSize: Int?
    var isClearedLocally: Bool = false
    var pendingPastePreview: String?
    var pasteRejectedMessage: String?
    var ctrlArmed: Bool = false
    var altArmed: Bool = false

    @ObservationIgnored weak var view: InteractiveGhosttyView?
    @ObservationIgnored var onFontOffsetChange: ((Int) -> Void)?
    @ObservationIgnored var currentScaledDefault: CGFloat = 13
    @ObservationIgnored var currentFontOffset: Int = 0
    @ObservationIgnored private var savedScrollbackBytes: Data = Data()

    var hasActiveModifiers: Bool { ctrlArmed || altArmed }

    func focusKeyboard() {
        guard let view, view.isWritable, !isFinding else { return }
        _ = view.becomeFirstResponder()
    }

    func hideKeyboard() {
        guard let view else { return }
        _ = view.resignFirstResponder()
    }

    func scrollToBottom() {
        _ = view?.performBindingAction("scroll_to_bottom")
        isScrolledUp = false
    }

    func beginFind() {
        isFinding = true
        clearModifiers()
        view?.resignFirstResponder()
    }

    func updateSearch() {
        searchSelected = nil
        searchTotal = nil
        guard !searchNeedle.isEmpty else {
            _ = view?.performBindingAction("end_search")
            return
        }
        _ = view?.performBindingAction("search:\(searchNeedle)")
    }

    func previousMatch() {
        _ = view?.performBindingAction("navigate_search:previous")
    }

    func nextMatch() {
        _ = view?.performBindingAction("navigate_search:next")
    }

    func endFind(restoreFocus: Bool) {
        searchNeedle = ""
        searchSelected = nil
        searchTotal = nil
        _ = view?.performBindingAction("end_search")
        isFinding = false
        if restoreFocus {
            DispatchQueue.main.async { [weak self] in
                self?.focusKeyboard()
            }
        }
    }

    func clearModifiers() {
        ctrlArmed = false
        altArmed = false
        view?.accessoryBar.clearModifiers()
    }

    func sendQuickSequence(_ sequence: String) {
        guard let view, view.isWritable, !isFinding, !reviewing else { return }
        if !view.isFirstResponder {
            _ = view.becomeFirstResponder()
            resumeEvents()
        }
        view.emitExplicitInput(sequence)
    }

    func applyFontPointSize(_ pointSize: Int) {
        let ghosttyPoints = Float(Double(pointSize) * InteractiveTerminalSurface.ghosttyIOSDpiScale)
        view?.clearFittedHostSize()
        _ = view?.performBindingAction("set_font_size:\(ghosttyPoints)")
        if let view, !view.isWritable, let hostSize {
            try? view.fitHost(hostSize)
        }
    }

    func recordFeedBytes(_ data: Data) {
        guard canRestore else { return }
        guard savedScrollbackBytes.count + data.count <= 512 * 1024 else {
            isClearedLocally = false
            canRestore = false
            savedScrollbackBytes = Data()
            return
        }
        savedScrollbackBytes.append(data)
    }

    func resetRecordedBytes(_ data: Data) {
        isClearedLocally = false
        canRestore = true
        savedScrollbackBytes = data
    }

    func clearScreenLocally() {
        guard let view, !isClearedLocally, canRestore, modes.atTextBoundary, !view.isAlternateScreen else { return }
        isClearedLocally = true
        // Hide current screen and scrollback locally without sending clear or Ctrl-L to the host PTY.
        view.session.receiveReplay(Data("\u{1b}[3J\u{1b}[2J\u{1b}[H".utf8))
    }

    func restoreClearedScreen() {
        guard let view, isClearedLocally, canRestore, modes.atTextBoundary else { return }
        isClearedLocally = false
        var restore = Data("\u{1b}[3J\u{1b}[2J\u{1b}[H".utf8)
        restore.append(savedScrollbackBytes)
        view.session.receiveReplay(restore)
    }

    @ObservationIgnored weak var store: PhoneTerminalStore?
    @ObservationIgnored var gate = TerminalInputGate()
    @ObservationIgnored var modes = TerminalOutputFilter()
    @ObservationIgnored private var client: CompanionRelayClient?
    @ObservationIgnored private var token = UUID()
    @ObservationIgnored private var writes: Task<Void, Never>?
    @ObservationIgnored private var resize: Task<Void, Never>?
    @ObservationIgnored private var expiry: Task<Void, Never>?
    @ObservationIgnored private var deadline: Date?
    @ObservationIgnored private var acknowledged: TerminalSize?
    @ObservationIgnored private var awaiting: TerminalSize?
    @ObservationIgnored private var queued = 0
    @ObservationIgnored private var uncertain = false
    @ObservationIgnored private var frozenPaste: (TerminalPaste, TerminalPermit, UInt64)?
    @ObservationIgnored var expectedGrant: UInt64?
    @ObservationIgnored var mountedID: String?
    @ObservationIgnored var generation: UInt64 = 0
    @ObservationIgnored var attachment: String?
    @ObservationIgnored var writerEpoch: UInt64 = 0
    var retry = UUID()
    var failure: String?
    var revoked = false
    var link: URL?
    var mounted: UUID?
    var pasteChanged = false
    var reviewing = false
    var hostSize: TerminalSize?
    var canRestore = true
    @ObservationIgnored var onFind: (() -> Void)?
    #if DEBUG && targetEnvironment(simulator)
    @ObservationIgnored var onBenchAttachReady: ((InteractiveGhosttyView) -> Void)?
    @ObservationIgnored var onBenchWriterReady: ((InteractiveGhosttyView) -> Void)?
    @ObservationIgnored var onBenchLiveOutput: ((Data) -> Void)?
    var isBenchWriterReady: Bool {
        guard let view, view.isWritable, view.isFirstResponder, gate.epoch == writerEpoch,
              deadline.map({ $0 > Date() }) == true, acknowledged == measured, awaiting == nil else { return false }
        return true
    }
    #endif

    func stopEvents() {
        gate.invalidate()
        frozenPaste = nil
        pendingPastePreview = nil
        clearModifiers()
        view?.cancelMarkedText()
        view?.accessoryBar.stopArrowRepeat()
    }

    func detach(blank: Bool = false) {
        let previous = token
        token = UUID()
        if let client { Task { await client.cancelTerminal(previous) } }
        expiry?.cancel()
        resize?.cancel()
        writes?.cancel()
        writes = nil
        queued = 0
        stopEvents()
        hideKeyboard()
        deadline = nil
        expectedGrant = nil
        attachment = nil
        writerEpoch = 0
        acknowledged = nil
        awaiting = nil
        if let id = mountedID { store?.releaseControl(sessionID: id) }
        if blank {
            view?.isHidden = true
            view?.session.discardPendingOutput()
            view?.clearSpokenLine()
            savedScrollbackBytes = Data()
            modes = TerminalOutputFilter()
            link = nil
            searchNeedle = ""
            isFinding = false
            hostSize = nil
        }
    }

    func lockInput() {
        guard let id = mountedID, deadline != nil || expectedGrant != nil else { return }
        if deadline != nil { submit(.release, permit: TerminalPermit()) }
        deadline = nil
        expectedGrant = nil
        stopEvents()
        hideKeyboard()
        store?.change(id) { $0.owner = .none; $0.connectionState = .inputLocked }
    }

    func release() {
        lockInput()
        if let id = mountedID { store?.change(id) { $0.connectionState = .connected } }
    }

    func start(store: PhoneTerminalStore, id: String) async {
        guard !store.demoMode, let view, mounted == view.instance, view.window != nil, !view.isHidden else { return }
        if store.activeSurface !== self { store.activeSurface?.detach(blank: true) }
        store.activeSurface = self
        self.store = store
        mountedID = id
        let run = token
        do {
            let (client, gen) = try await store.connection()
            guard token == run, !Task.isCancelled else { return }
            self.client = client
            generation = gen
            guard let project = store.session(id: id)?.projectID, let revision = store.grantVersions[project] else {
                throw CompanionRPCError(code: "not_found", message: "")
            }
            let ticket = store.redemption
            store.redemption = nil
            let redeem = ticket?.id == id && ticket?.generation == gen ? ticket?.operation : nil
            expectedGrant = redeem == nil ? nil : 2
            let output = TerminalOutputPipeline()
            try await client.terminalWatch(gen, id: id, operation: redeem, token: run, retainRevision: revision) { [weak self] event in
                guard let self, self.token == run, self.view === view, view.window != nil,
                      store.activeSurface === self, store.app?.appIsActive == true else { throw CancellationError() }
                try await self.receive(event, view: view, store: store, id: id, output: output, run: run)
            }
            // A retained screen needs a live authorization subscription.
            // Even a clean END leaves no authority to display it.
            throw CompanionRPCError(code: "not_found", message: "")
        } catch {
            guard token == run, !Task.isCancelled else { return }
            let ended = store.session(id: id)?.connectionState.isEnded == true
            let code = ended ? "not_found" : (error as? CompanionRPCError)?.code
            uncertain = uncertain || deadline != nil || queued > 0 || code == "input_stopped"
            detach()
            view.accessibilityElementsHidden = true
            view.isAccessibilityElement = false
            switch code {
            case "not_found","denied","standing_revoked":
                detach(blank: true)
                store.sessions.removeAll { $0.id == id }
                revoked = true
                failure = "Terminal access ended"
            case "too_many_viewers": failure = "This terminal is open in four places."
            case "too_many_streams": failure = "Too many live views are open."
            case "overflow","memory_limit": failure = "Too much output to display."
            case "snapshot_failed","grid_changed": failure = "Couldn’t restore the screen."
            case "connection_slow": failure = "Connection too slow for typing."
            default:
                if case TerminalFailure.slow = error { failure = "Connection too slow for typing."; return }
                if case TerminalFailure.invalid = error { failure = "Couldn’t restore the screen."; return }
                store.change(id) { $0.connectionState = uncertain ? .inputStopped(reconnecting: true) : .reconnecting }
                let waiting = token
                var reconnected = false
                if let app = store.app, app.appIsActive {
                    for delayMs in [0, 250, 750, 1500] {
                        if delayMs > 0 { try? await Task.sleep(for: .milliseconds(delayMs)) }
                        guard token == waiting, !Task.isCancelled, app.appIsActive else { break }
                        if await app.reconnect(quiet: true) {
                            reconnected = true
                            break
                        }
                    }
                }
                guard reconnected, token == waiting, !Task.isCancelled else {
                    if token == waiting { failure = "Can’t reach \(store.macName)" }
                    return
                }
                if (try? await client?.terminalGeneration()) != generation || code == "input_stopped" {
                    retry = UUID()
                } else { failure = "Couldn’t restore the screen." }
            }
        }
    }

    private func receive(_ event: TerminalEvent, view: InteractiveGhosttyView, store: PhoneTerminalStore, id: String,
                         output: TerminalOutputPipeline, run: UUID) async throws {
        let session = view.session
        func checkAttachment() throws {
            guard !Task.isCancelled, token == run, self.view === view, view.window != nil,
                  store.activeSurface === self, store.app?.appIsActive == true else { throw CancellationError() }
        }
        switch event {
        case .meta(let size, let shortened):
            modes = TerminalOutputFilter()
            hostSize = size
            store.change(id) { $0.shortened = shortened }
            try view.fitHost(size)
        case .replay(let bytes):
            await output.appendReplay(bytes)
        case .ready:
            let replay = await output.finishReplay()
            try checkAttachment()
            resetRecordedBytes(replay.bytes)
            session.receiveReplay(replay.bytes)
            guard await TerminalOutputPipeline.drain({ session.waitForPendingOutput() }) else { throw TerminalFailure.invalid }
            try checkAttachment()
            modes = replay.modes
            store.change(id) { $0.isAlternateScreen = modes.alternate }
        case .role(let nonce, let epoch, let occupied, let until):
            attachment = nonce
            let previous = writerEpoch
            writerEpoch = epoch
            if let until {
                guard (expectedGrant == epoch || (previous == epoch && deadline != nil)), !uncertain,
                      until > Date(), until.timeIntervalSinceNow <= 65 else { throw TerminalFailure.stopped }
                expectedGrant = nil
                setExpiry(until)
                store.change(id) { $0.owner = .thisDevice(locksAt: until); $0.connectionState = .connected }
                if previous != epoch {
                    scrollToBottom()
                    acknowledged = nil
                    view.superview?.setNeedsLayout()
                    scheduleGrid()
                }
            } else {
                let locked = deadline != nil && !occupied
                deadline = nil
                if epoch != previous {
                    stopEvents()
                    hideKeyboard()
                    acknowledged = nil
                    awaiting = nil
                    if expectedGrant != nil && epoch >= expectedGrant! { expectedGrant = nil }
                }
                store.change(id) {
                    $0.owner = occupied ? .anotherDevice(name: nil) : .none
                    $0.connectionState = uncertain ? .inputStopped(reconnecting: false) : locked ? .inputLocked : .connected
                }
                view.superview?.setNeedsLayout()
            }
            #if DEBUG && targetEnvironment(simulator)
            if previous == 0 && epoch > 0 {
                onBenchAttachReady?(view)
            }
            #endif
        case .output(let bytes):
            let filtered = await output.live(bytes)
            try checkAttachment()
            guard await TerminalOutputPipeline.admit(filtered.bytes.count, pending: { session.pendingOutputByteCount },
                                                       barrier: { session.waitForPendingOutput() }) else {
                throw CompanionRPCError(code: "overflow", message: "")
            }
            try checkAttachment()
            let alternate = modes.alternate
            modes = filtered.modes
            if alternate != modes.alternate { store.change(id) { $0.isAlternateScreen = modes.alternate } }
            view.feedLiveData(filtered.bytes)
        case .grid(let size):
            guard await TerminalOutputPipeline.drain({ session.waitForPendingOutput() }) else { throw TerminalFailure.invalid }
            try checkAttachment()
            hostSize = size
            if deadline == nil { try view.fitHost(size) }
            else if awaiting != size { throw TerminalFailure.stopped }
        case .accepted(let epoch, let until, let size):
            guard deadline != nil, writerEpoch == epoch else { return }
            setExpiry(until)
            if let current = store.session(id: id)?.owner,
               case .thisDevice(let shown) = current,
               abs(shown.timeIntervalSince(until)) < 10 {
                // Keep exact lock timer via setExpiry(until) without triggering a full SwiftUI body/updateUIView pass per keystroke.
            } else {
                store.change(id) { $0.owner = .thisDevice(locksAt: until) }
            }
            if let size {
                guard size == awaiting else { throw TerminalFailure.stopped }
                awaiting = nil
                acknowledged = size
                if size == measured { resumeEvents() } else { scheduleGrid() }
            }
        case .stopped: stopped()
        case .exit(let code, let signal):
            deadline = nil
            stopEvents()
            hideKeyboard()
            store.change(id) { $0.owner = .none; $0.connectionState = .ended(exitCode: code, signal: signal) }
        }
    }

    private func setExpiry(_ until: Date) {
        deadline = until
        expiry?.cancel()
        expiry = Task { [weak self] in
            try? await Task.sleep(for: .seconds(max(0, min(60, until.timeIntervalSinceNow))))
            guard !Task.isCancelled, self?.deadline == until else { return }
            self?.lockInput()
        }
    }

    private var measured: TerminalSize { .init(min(500,max(2,columns)), min(200,max(1,rows))) }
    func scheduleGrid() {
        guard deadline != nil else { return }
        stopEvents()
        resize?.cancel()
        resize = Task { [weak self] in
            try? await Task.sleep(for: .milliseconds(120))
            guard let self, !Task.isCancelled, self.awaiting == nil, self.deadline != nil,
                  self.view?.isWritable == true else { return }
            let size = self.measured
            if size == self.acknowledged { self.resumeEvents(); return }
            self.awaiting = size
            self.submit(.grid(size), permit: TerminalPermit())
        }
    }

    func resumeEvents() {
        guard !isFinding, !reviewing, view?.isFirstResponder == true else { return }
        if store == nil { gate.enable(epoch: 1); return }
        guard deadline.map({ $0 > Date() }) == true, acknowledged == measured, awaiting == nil,
              gate.epoch != writerEpoch else { return }
        gate.enable(epoch: writerEpoch)
        #if DEBUG && targetEnvironment(simulator)
        if let view { onBenchWriterReady?(view) }
        #endif
    }

    func send(_ text: String, paste: Bool = false) {
        guard let view, view.isWritable, view.window?.isKeyWindow == true, !isFinding,
              !reviewing, !view.hasSelectedText,
              store?.app?.appIsActive == true, gate.epoch == writerEpoch, !text.isEmpty,
              deadline.map({ $0 > Date() }) == true, acknowledged == measured, awaiting == nil,
              paste || view.isFirstResponder else { return }
        submit(.input(text), permit: gate.permit, paste: paste)
    }

    private func submit(_ command: TerminalCommand, permit: TerminalPermit, paste: Bool = false) {
        guard let client else { return }
        guard queued < 16 else { stopped(); return }
        let previous = writes, run = token, epoch = writerEpoch, gen = generation
        queued += 1
        writes = Task { [weak self] in
            await previous?.value
            guard let self, !Task.isCancelled, self.token == run else { return }
            self.queued -= 1
            guard self.writerEpoch == epoch else { return }
            guard permit.valid else { self.stopped(); return }
            do { try await client.terminalSend(gen, token: run, epoch: epoch, command: command, permit: permit, paste: paste) }
            catch {
                guard self.token == run, self.writerEpoch == epoch else { return }
                if case TerminalFailure.slow = error { self.failure = "Connection too slow for typing." }
                self.stopped()
            }
        }
    }

    func stopped() {
        uncertain = true
        detach()
        if let id = mountedID { store?.change(id) { $0.connectionState = .inputStopped(reconnecting: true) } }
        if failure == nil { retry = UUID() }
    }

    func reviewed() {
        uncertain = false
        if let id = mountedID, attachment != nil { store?.acknowledgeInputStopped(sessionID: id) }
        scrollToBottom()
    }

    func requestPasteFromClipboard() {
        guard let view, view.isWritable, !isFinding, !reviewing else { return }
        view.endSelection()
        if !view.isFirstResponder { focusKeyboard() }
        guard gate.epoch != nil, view.isFirstResponder else { return }
        clearModifiers()
        view.cancelMarkedText()
        guard let raw = UIPasteboard.general.string, !raw.isEmpty else { return }
        guard let paste = TerminalPaste(raw, bracketed: modes.bracketedPaste) else {
            pasteRejectedMessage = "Remove control characters or paste less text."
            return
        }
        if paste.requiresReview {
            frozenPaste = (paste, gate.permit, modes.pasteRevision)
            pendingPastePreview = paste.text
        } else if store == nil {
            view.emitExplicitInput(paste.payload)
        } else {
            send(paste.payload, paste: true)
        }
    }

    func cancelPaste() {
        pendingPastePreview = nil
        frozenPaste = nil
    }

    func commitReviewedPaste(_ text: String) {
        defer { pendingPastePreview = nil; frozenPaste = nil }
        guard let (paste, permit, version) = frozenPaste, permit.valid, paste.text == text else { return }
        guard version == modes.pasteRevision, modes.bracketedPaste == paste.bracketed else { pasteChanged = true; return }
        send(paste.payload, paste: true)
    }
}

/// The viewport clips a watcher to the Mac grid, without resizing the Mac. A writer uses the safe rectangle.
@MainActor
final class PhoneGridViewport: UIScrollView {
    let grid = InteractiveGhosttyView(frame: .zero)
    override init(frame: CGRect) {
        super.init(frame: frame)
        contentInsetAdjustmentBehavior = .never
        isDirectionalLockEnabled = true
        delaysContentTouches = false
        addSubview(grid)
    }
    @available(*, unavailable)
    required init?(coder: NSCoder) { fatalError() }

    override func layoutSubviews() {
        super.layoutSubviews()
        guard !bounds.isEmpty else { return }
        if grid.isWritable {
            if grid.frame.size != bounds.size {
                grid.frame = CGRect(origin: .zero, size: bounds.size)
                contentSize = bounds.size
                grid.setNeedsLayout()
            }
            if contentOffset != .zero {
                contentOffset = .zero
            }
            return
        }
        let target = grid.surfaceController?.hostSize
        let size = target.flatMap { grid.pixelSize($0) } ?? bounds.size
        if grid.frame.size != size {
            grid.frame = CGRect(origin: .zero, size: size)
            contentSize = size
            grid.setNeedsLayout()
        }
    }

    func followCursor() {
        guard !grid.isWritable, !isTracking, !isDecelerating, !grid.hasSelectedText, grid.surfaceController?.isScrolledUp != true else { return }
        let rect = grid.caretRect(for: grid.endOfDocument)
        if !rect.isEmpty { scrollRectToVisible(rect.insetBy(dx: -8, dy: -4), animated: false) }
    }
}
// MARK: - SwiftUI Representable

struct InteractiveTerminalSurface: UIViewRepresentable {
    let demo: Bool
    let sessionID: String
    let initialANSI: String
    let isAlternateScreen: Bool
    let isWritable: Bool
    let isConnecting: Bool
    let autoFocusWhenWritable: Bool
    let direction: TerminalVisualDirection
    let pointSize: Int
    let scaledDefault: CGFloat
    let fontOffset: Int
    var isHidden: Bool = false
    var onDemoInput: ((Data, @escaping @MainActor (Data) -> Void) -> Void)? = nil
    let controller: TerminalSurfaceController

    @Environment(\.colorScheme) private var scheme
    @Environment(\.toolrollAppearance) private var appearance

    static let ghosttyIOSDpiScale = 72.0 / 96.0
    static let terminalFontFamily: String = {
        let descriptor = CTFontDescriptorCreateWithAttributes([kCTFontFamilyNameAttribute: "SF Mono"] as CFDictionary)
        let matches = CTFontDescriptorCreateMatchingFontDescriptors(descriptor, nil) as? [CTFontDescriptor]
        return (matches?.isEmpty == false) ? "SF Mono" : "Menlo"
    }()

    /// Reuse one Ghostty app/config controller across terminal opens (libghostty-spm is designed for shared controllers;
    /// each UITerminalView still owns its own isolated surface and InMemoryTerminalSession).
    @MainActor
    private static var cachedGhostty: (controller: TerminalController, signature: String, pointSize: Int)?

    @MainActor
    private func sharedGhosttyController() -> TerminalController? {
        if let cached = Self.cachedGhostty {
            if cached.signature != visualSignature || cached.pointSize != pointSize {
                let config = buildConfiguration()
                guard cached.controller.updateConfigSource(.generated(config.rendered)),
                      cached.controller.lastConfigurationIssue == nil else { return nil }
                Self.cachedGhostty = (cached.controller, visualSignature, pointSize)
            }
            return cached.controller
        }
        let config = buildConfiguration()
        let created = TerminalController(configuration: config, theme: TerminalTheme())
        guard created.lastConfigurationIssue == nil else { return nil }
        Self.cachedGhostty = (created, visualSignature, pointSize)
        return created
    }

    func makeUIView(context: Context) -> PhoneGridViewport {
        let viewport = PhoneGridViewport(frame: .zero)
        let view = viewport.grid
        controller.view = view
        controller.currentScaledDefault = scaledDefault
        controller.currentFontOffset = fontOffset
        view.surfaceController = controller
        viewport.isHidden = isHidden
        viewport.accessibilityElementsHidden = isHidden
        if demo {
            let demoHandler = onDemoInput
            view.onExplicitKey = { [weak view] key in
                if let demoHandler {
                    demoHandler(Data(key.utf8)) { [weak view] reply in
                        if !reply.isEmpty { view?.feedLiveData(reply) }
                    }
                } else {
                    view?.feedLiveData(DemoTerminalFixtures.response(to: key))
                }
            }
        } else {
            view.onExplicitKey = { [weak controller] key in controller?.send(key) }
        }
        view.delegate = view
        view.isWritable = isWritable
        view.isAlternateScreen = isAlternateScreen
        view.isFinding = controller.isFinding
        view.autoFocusOnAttach = isWritable && autoFocusWhenWritable
        view.sessionID = sessionID
        view.configuration = TerminalSurfaceOptions(
            backend: .inMemory(view.session),
            scrollBehavior: .restsAnywhere
        )
        guard let ghosttyController = sharedGhosttyController() else {
            view.reportFailure()
            return viewport
        }
        view.appliedVisualSignature = visualSignature
        view.appliedFontSize = pointSize
        view.controller = ghosttyController
        view.accessibilityIdentifier = "terminal.surface"
        view.isAccessibilityElement = true
        view.accessibilityLabel = "Terminal"
        view.interactions.filter { $0 is UIDropInteraction }.forEach(view.removeInteraction)
        viewport.isHidden = isHidden
        viewport.accessibilityElementsHidden = isHidden
        if demo && !isConnecting {
            view.loadInitialANSI(initialANSI)
        }
        return viewport
    }

    func updateUIView(_ viewport: PhoneGridViewport, context: Context) {
        let view = viewport.grid
        controller.view = view
        controller.currentScaledDefault = scaledDefault
        controller.currentFontOffset = fontOffset

        let wasWritable = view.isWritable
        view.isWritable = isWritable
        view.isAlternateScreen = isAlternateScreen
        view.isFinding = controller.isFinding

        // Update theme/colorScheme live without destroying the Metal surface.
        if view.appliedVisualSignature != visualSignature, let ghosttyController = view.controller {
            let config = buildConfiguration()
            if ghosttyController.updateConfigSource(.generated(config.rendered)) {
                view.appliedVisualSignature = visualSignature
                if Self.cachedGhostty?.controller === ghosttyController {
                    Self.cachedGhostty = (ghosttyController, visualSignature, pointSize)
                }
                // Re-apply active font size after config reload.
                controller.applyFontPointSize(pointSize)
            }
        }

        // Update font size smoothly without rebuilding the surface.
        if view.appliedFontSize != pointSize, controller.pinchingPointSize == nil {
            view.appliedFontSize = pointSize
            controller.applyFontPointSize(pointSize)
        }

        viewport.isHidden = isHidden
        viewport.accessibilityElementsHidden = isHidden
        if demo {
            let demoHandler = onDemoInput
            view.onExplicitKey = { [weak view] key in
                if let demoHandler {
                    demoHandler(Data(key.utf8)) { [weak view] reply in
                        if !reply.isEmpty { view?.feedLiveData(reply) }
                    }
                } else {
                    view?.feedLiveData(DemoTerminalFixtures.response(to: key))
                }
            }
        }
        // Handle session swap cleanly.
        if view.sessionID != sessionID {
            view.sessionID = sessionID
            if demo && !isConnecting {
                view.reloadSessionANSI(initialANSI)
            }
        }

        // Handle role transitions between Watching (hollow cursor) and Writing (solid cursor + keyboard).
        if !isWritable && wasWritable {
            view.accessoryBar.clearModifiers()
            _ = view.resignFirstResponder()
        } else if isWritable && !wasWritable && autoFocusWhenWritable && !controller.isFinding {
            DispatchQueue.main.async { [weak view] in
                guard let view, view.isWritable, !view.isFinding else { return }
                _ = view.becomeFirstResponder()
            }
        } else if !isWritable && view.isFirstResponder {
            _ = view.resignFirstResponder()
        }
    }

    static func dismantleUIView(_ viewport: PhoneGridViewport, coordinator: ()) {
        let view = viewport.grid
        if view.surfaceController?.view === view { view.surfaceController?.stopEvents() }
        view.accessoryBar.stopArrowRepeat()
        view.onExplicitKey = nil
        view.delegate = nil
        view.surfaceController = nil
        view.controller = nil
        view.session.discardPendingOutput()
    }

    private var visualSignature: String {
        "\(scheme == .dark ? "dark" : "light")|\(appearance.model.value.theme)|\(appearance.model.value.accentChoice.rawValue)|\(direction.rawValue)"
    }

    private func buildConfiguration() -> TerminalConfiguration {
        let colors = appearance.model.value.palette.colors
        let traits = UITraitCollection(userInterfaceStyle: scheme == .dark ? .dark : .light)
        func rgbComponents(_ color: Color) -> (CGFloat, CGFloat, CGFloat) {
            let resolved = UIColor(color).resolvedColor(with: traits)
            var r: CGFloat = 0, g: CGFloat = 0, b: CGFloat = 0
            resolved.getRed(&r, green: &g, blue: &b, alpha: nil)
            return (min(1, max(0, r)), min(1, max(0, g)), min(1, max(0, b)))
        }
        func luminance(_ c: (CGFloat, CGFloat, CGFloat)) -> CGFloat {
            func channel(_ v: CGFloat) -> CGFloat {
                v <= 0.03928 ? v / 12.92 : pow((v + 0.055) / 1.055, 2.4)
            }
            return 0.2126 * channel(c.0) + 0.7152 * channel(c.1) + 0.0722 * channel(c.2)
        }
        func contrastRatio(_ a: (CGFloat, CGFloat, CGFloat), _ b: (CGFloat, CGFloat, CGFloat)) -> CGFloat {
            let la = luminance(a), lb = luminance(b)
            return (max(la, lb) + 0.05) / (min(la, lb) + 0.05)
        }
        func hexFrom(_ c: (CGFloat, CGFloat, CGFloat)) -> String {
            let rgb = [c.0, c.1, c.2].map { Int(($0 * 255).rounded()) }
            return String(format: "#%02X%02X%02X", rgb[0], rgb[1], rgb[2])
        }
        func hex(_ color: Color) -> String { hexFrom(rgbComponents(color)) }

        // Direction B ("Inset workspace") paints the opaque grid on surface.cell so both cards read clearly in dark mode.
        let bgColor: Color = direction == .insetWorkspace ? colors.surfaceCell : colors.terminalBackground
        let bgRGB = rgbComponents(bgColor)
        var cursorRGB = rgbComponents(colors.terminalCursor)
        if contrastRatio(cursorRGB, bgRGB) < 4.6 {
            let factor: CGFloat = scheme == .dark ? 1.25 : 0.72
            for _ in 0..<4 where contrastRatio(cursorRGB, bgRGB) < 4.6 {
                cursorRGB = (
                    min(1, max(0, cursorRGB.0 * factor)),
                    min(1, max(0, cursorRGB.1 * factor)),
                    min(1, max(0, cursorRGB.2 * factor))
                )
            }
        }

        return TerminalConfiguration { builder in
            builder.withFontFamily(Self.terminalFontFamily)
            builder.withFontSize(Float(Double(pointSize) * Self.ghosttyIOSDpiScale))
            builder.withBackground(hexFrom(bgRGB))
            builder.withForeground(hex(colors.terminalForeground))
            builder.withCursorStyle(.block)
            builder.withCursorStyleBlink(false)
            builder.withCursorColor(hexFrom(cursorRGB))
            builder.withCursorText(hexFrom(bgRGB))
            builder.withSelectionBackground(hex(colors.terminalSelection))
            builder.withSelectionForeground(hex(colors.terminalForeground))
            builder.withMinimumContrast(4.5)
            for (index, color) in colors.terminalAnsi.enumerated() {
                builder.withPalette(index, color: hex(color))
            }
            // Direction A: 8 pt horizontal, 4 pt vertical once only.
            // Direction B: 8 pt horizontal, 8 pt vertical, +10% cell height.
            builder.withWindowPaddingX(8)
            builder.withWindowPaddingY(direction == .insetWorkspace ? 8 : 4)
            if direction == .insetWorkspace {
                builder.withCustom("adjust-cell-height", "10%")
            }
            builder.withCustom("scrollback-limit", "10000000")
            builder.withCustom("keybind", "clear")
            builder.withCustom("copy-on-select", "false")
            builder.withCustom("clipboard-read", "deny")
            builder.withCustom("clipboard-write", "deny")
        }
    }
}

// MARK: - Interactive UITerminalView Subclass

@MainActor
final class InteractiveGhosttyView: UITerminalView,
    TerminalSurfaceLifecycleDelegate,
    TerminalSurfaceSearchDelegate,
    TerminalSurfaceScrollbarDelegate,
    TerminalSurfaceResizeDelegate,
    TerminalSurfaceGridResizeDelegate,
    TerminalSurfaceFocusDelegate,
    TerminalSurfaceClipboardConfirmationDelegate,
    TerminalSurfaceOpenURLDelegate
{
    static weak var keyboardOwner: InteractiveGhosttyView?
    let instance = UUID()

    /// Keep InMemoryTerminalSession.write a sink in every state (design.md §6 Ghostty boundary).
    let session = InMemoryTerminalSession(write: { _ in }, resize: { _ in })

    weak var surfaceController: TerminalSurfaceController?
    var onExplicitKey: ((String) -> Void)?
    var isWritable: Bool = false {
        didSet {
            if isWritable != oldValue {
                superview?.setNeedsLayout()
                reloadInputViews()
            }
        }
    }
    var isAlternateScreen: Bool = false
    var isFinding: Bool = false
    var autoFocusOnAttach: Bool = false
    var sessionID: String = ""
    var appliedVisualSignature: String = ""
    var appliedFontSize: Int = 13

    private var initialANSIStorage: String = ""
    private var pendingANSI: String?
    private var hasLoadedInitial = false
    private var hasMeasuredLayoutGrid = false
    private var lastGrid: (columns: Int, rows: Int) = (0, 0)
    private var pinchBaseOffset: Int = 0
    private var pinchBasePointSize: Int = 13

    lazy var accessoryBar: TerminalAccessoryBarView = {
        let bar = TerminalAccessoryBarView()
        bar.applicationCursor = { [weak self] in self?.surfaceController?.modes.applicationCursor == true }
        bar.onSendSequence = { [weak self] seq in
            self?.emitExplicitInput(seq)
        }
        bar.onCopy = { [weak self] in
            self?.copyFromAccessoryBar() ?? false
        }
        bar.onPaste = { [weak self] in
            self?.surfaceController?.requestPasteFromClipboard()
        }
        bar.onModifiersChanged = { [weak self] ctrl, alt in
            self?.surfaceController?.ctrlArmed = ctrl
            self?.surfaceController?.altArmed = alt
        }
        bar.onLayout = { [weak self] in
            self?.syncKeyboardGeometryFromAccessoryBar()
        }
        return bar
    }()

    override init(frame: CGRect) {
        super.init(frame: frame)
        installCustomPinchGesture()
        observeKeyboard()
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) {
        fatalError("init(coder:) has not been implemented")
    }

    // MARK: - First Responder & Keyboard

    override var canBecomeFirstResponder: Bool {
        isWritable && !isFinding
    }

    override var inputAccessoryView: UIView? {
        (isWritable && !isFinding) ? accessoryBar : nil
    }

    override func toggleSoftwareKeyboard() {
        // Tap focuses only an already authorized writer (design.md §3B & §3C).
        guard isWritable, !isFinding else { return }
        if !isFirstResponder {
            _ = becomeFirstResponder()
        }
    }

    @discardableResult
    override func becomeFirstResponder() -> Bool {
        guard isWritable, !isFinding else { return false }
        Self.keyboardOwner = self
        let acquired = super.becomeFirstResponder()
        if !acquired && Self.keyboardOwner === self { Self.keyboardOwner = nil }
        if acquired {
            surfaceController?.resumeEvents()
            surfaceController?.isKeyboardVisible = true
        }
        return acquired
    }

    @discardableResult
    override func resignFirstResponder() -> Bool {
        accessoryBar.stopArrowRepeat()
        accessoryBar.clearModifiers()
        surfaceController?.stopEvents()
        rightOption = false
        let resigned = super.resignFirstResponder()
        if resigned && Self.keyboardOwner === self { Self.keyboardOwner = nil }
        surfaceController?.isKeyboardVisible = false
        surfaceController?.keyboardBottomPadding = 0
        return resigned
    }

    override func didMoveToWindow() {
        super.didMoveToWindow()
        if window == nil, surfaceController?.view === self {
            surfaceController?.stopEvents()
            if Self.keyboardOwner === self { Self.keyboardOwner = nil }
        }
        if window != nil, autoFocusOnAttach, isWritable, !isFinding, !isFirstResponder {
            autoFocusOnAttach = false
            DispatchQueue.main.async { [weak self] in
                guard let self, self.isWritable, !self.isFinding, self.window != nil else { return }
                _ = self.becomeFirstResponder()
            }
        }
    }

    // MARK: - Direct Input Interception (never via InMemoryTerminalSession.write)

    func cancelMarkedText() {
        surfaceController?.gate.mark(nil)
        if markedTextRange != nil { super.setMarkedText(nil, selectedRange: NSRange(location: 0, length: 0)) }
    }

    private var acceptsKey: Bool {
        isWritable && isFirstResponder && !isFinding && window?.isKeyWindow == true &&
        surfaceController?.gate.epoch != nil && surfaceController?.pendingPastePreview == nil &&
        surfaceController?.reviewing == false && !hasSelectedText
    }

    override func setMarkedText(_ markedText: String?, selectedRange: NSRange) {
        guard acceptsKey else { cancelMarkedText(); return }
        surfaceController?.gate.mark(markedText)
        super.setMarkedText(markedText, selectedRange: selectedRange)
    }

    override func unmarkText() {
        let commit = surfaceController?.gate.commit()
        cancelMarkedText()
        if let commit, acceptsKey { emitExplicitInput(commit) }
    }

    override func replace(_ range: UITextRange, withText text: String) {
        guard acceptsKey, surfaceController?.gate.composing == true else { return }
        insertText(text)
    }

    override func insertText(_ text: String) {
        guard acceptsKey, !text.isEmpty else { return }
        if surfaceController?.gate.composing == true {
            guard let commit = surfaceController?.gate.commit(text) else { return }
            cancelMarkedText()
            emitExplicitInput(commit)
            return
        }
        let mods = accessoryBar.consumeModifiersForNextKey()
        let code: UInt16 = text == "\r" || text == "\n" ? 36 : text == "\t" ? 48 : .max
        if let encoded = TerminalCodec.key(code, characters: text, control: mods.ctrl, alt: mods.alt) {
            emitExplicitInput(encoded)
        } else if mods.ctrl || mods.alt {
            UIAccessibility.post(notification: .announcement, argument: "Key combination unavailable")
        } else if !text.unicodeScalars.contains(where: CharacterSet.controlCharacters.contains) {
            emitExplicitInput(text)
        }
    }

    override func deleteBackward() {
        guard acceptsKey else { return }
        if surfaceController?.gate.composing == true { super.deleteBackward(); return }
        let mods = accessoryBar.consumeModifiersForNextKey()
        if let key = TerminalCodec.key(51, control: mods.ctrl, alt: mods.alt) { emitExplicitInput(key) }
    }

    private var rightOption = false
    override func pressesBegan(_ presses: Set<UIPress>, with event: UIPressesEvent?) {
        var system = Set<UIPress>()
        for press in presses {
            guard let key = press.key else { system.insert(press); continue }
            let usage = key.keyCode.rawValue
            if usage == 230 { rightOption = true }
            let flags = key.modifierFlags
            if flags.contains(.command) {
                switch key.charactersIgnoringModifiers.lowercased() {
                case "f": surfaceController?.onFind?()
                case "v": surfaceController?.requestPasteFromClipboard()
                case "c": _ = copySelectedTextToPasteboard()
                case "k" where !isAlternateScreen:
                    if surfaceController?.isClearedLocally == true { surfaceController?.restoreClearedScreen() }
                    else { surfaceController?.clearScreenLocally() }
                case "+","=","-","0":
                    let value = key.charactersIgnoringModifiers
                    if let c = surfaceController {
                        c.onFontOffsetChange?(value == "0" ? 0 : max(-3, min(11, c.currentFontOffset + (value == "-" ? -1 : 1))))
                    }
                default: next?.pressesBegan([press], with: event)
                }
                continue
            }
            guard acceptsKey, markedTextRange == nil, !rightOption else { system.insert(press); continue }
            let codes: [Int: UInt16] = [40:36,41:53,42:51,43:48,73:114,74:115,75:116,76:117,77:119,78:121,
                79:124,80:123,81:125,82:126,88:76,58:122,59:120,60:99,61:118,62:96,63:97,64:98,65:100,66:101,67:109,68:103,69:111]
            if usage >= 224 { system.insert(press); continue }
            let mods = accessoryBar.consumeModifiersForNextKey()
            let ctrl = flags.contains(.control) || mods.ctrl, alt = flags.contains(.alternate) || mods.alt
            if let encoded = TerminalCodec.key(codes[usage] ?? .max, characters: key.charactersIgnoringModifiers,
                    applicationCursor: surfaceController?.modes.applicationCursor == true, shift: flags.contains(.shift),
                    control: ctrl, alt: alt) {
                emitExplicitInput(encoded)
            } else if ctrl || alt {
                UIAccessibility.post(notification: .announcement, argument: "Key combination unavailable")
            } else if textInputMode?.primaryLanguage?.hasPrefix("en") == true, !key.characters.isEmpty {
                insertText(key.characters)
            } else { system.insert(press) }
        }
        if !system.isEmpty { super.pressesBegan(system, with: event) }
    }

    override func pressesEnded(_ presses: Set<UIPress>, with event: UIPressesEvent?) {
        if presses.contains(where: { $0.key?.keyCode.rawValue == 230 }) { rightOption = false }
        super.pressesEnded(presses, with: event)
    }

    func emitExplicitInput(_ encoded: String) {
        guard acceptsKey, surfaceController?.gate.composing == false else { return }
        onExplicitKey?(encoded)
    }

    // MARK: - Edit Menu (Select, Copy, Paste)

    var hasSelectedText: Bool { selectedLine != nil || super.canPerformAction(#selector(copy(_:)), withSender: nil) }

    func endSelection() {
        guard hasSelectedText else { return }
        clearSpokenLine()
        if usesInlineTextSelection {
            usesInlineTextSelection = false
            usesInlineTextSelection = true
        }
        _ = performBindingAction("clear_selection")
    }

    func copyFromAccessoryBar() -> Bool {
        if hasSelectedText {
            let copied = copySelectedTextToPasteboard()
            if copied {
                UIAccessibility.post(notification: .announcement, argument: "Copied selection")
            }
            return copied
        }
        guard let raw = session.readViewportText() else {
            UIAccessibility.post(notification: .announcement, argument: "Nothing to copy")
            return false
        }
        let cleaned = raw
            .components(separatedBy: .newlines)
            .map { $0.replacingOccurrences(of: #"\s+$"#, with: "", options: .regularExpression) }
            .joined(separator: "\n")
            .trimmingCharacters(in: .newlines)
        guard !cleaned.isEmpty else {
            UIAccessibility.post(notification: .announcement, argument: "Nothing to copy")
            return false
        }
        UIPasteboard.general.string = cleaned
        UIAccessibility.post(notification: .announcement, argument: "Copied terminal output")
        return true
    }

    override func copySelectedTextToPasteboard() -> Bool {
        if let selectedLine {
            defer { clearSpokenLine() }
            guard selectedLine == currentLine else {
                UIAccessibility.post(notification: .announcement, argument: "Selected text is no longer available.")
                return false
            }
            UIPasteboard.general.string = selectedLine
            return true
        }
        guard super.copySelectedTextToPasteboard() else { return false }
        endSelection()
        return true
    }

    override func paste(_ sender: Any?) {
        guard isWritable, !isFinding else { return }
        surfaceController?.requestPasteFromClipboard()
    }

    override func canPerformAction(_ action: Selector, withSender sender: Any?) -> Bool {
        if action == #selector(paste(_:)) {
            return isWritable && !isFinding && UIPasteboard.general.hasStrings
        }
        if action == #selector(copy(_:)) || action == #selector(selectAll(_:)) {
            return super.canPerformAction(action, withSender: sender)
        }
        return false
    }

    override func touchMenuItems(for context: TerminalTouchMenuContext) -> [UIMenuElement] {
        terminalMenu(super.touchMenuItems(for: context))
    }

    override func touchSelectionMenuItems(for context: TerminalTouchSelectionMenuContext) -> [UIMenuElement] {
        terminalMenu(super.touchSelectionMenuItems(for: context))
    }

    private func terminalMenu(_ defaults: [UIMenuElement]) -> [UIMenuElement] {
        surfaceController?.clearModifiers()
        accessoryBar.stopArrowRepeat()
        cancelMarkedText()
        // Only keep the library's local selection actions and deliberate link activation.
        // Its default paste bypasses review.
        var items = defaults.filter {
            guard let action = $0 as? UIAction else { return false }
            return ["terminal.openLink", "terminal.select", "terminal.selectAll", "terminal.copy"].contains(action.identifier.rawValue)
        }
        if isWritable && UIPasteboard.general.hasStrings {
            items.append(UIAction(title: "Paste", image: UIImage(systemName: "doc.on.clipboard")) { [weak self] _ in
                self?.surfaceController?.requestPasteFromClipboard()
            })
        }
        return items
    }

    // MARK: - Pinch Zoom (design.md §3E: 1 pt per 8% scale, whole points, title preview)

    private func installCustomPinchGesture() {
        for recognizer in gestureRecognizers ?? [] where recognizer is UIPinchGestureRecognizer {
            recognizer.isEnabled = false
        }
        let pinch = UIPinchGestureRecognizer(target: self, action: #selector(handleDesignPinch(_:)))
        addGestureRecognizer(pinch)
    }

    @objc private func handleDesignPinch(_ gesture: UIPinchGestureRecognizer) {
        guard let controller = surfaceController else { return }
        switch gesture.state {
        case .began:
            pinchBaseOffset = controller.currentFontOffset
            let base = Int(controller.currentScaledDefault.rounded())
            pinchBasePointSize = max(PhoneTerminalStore.minFontSize, base + pinchBaseOffset)
            controller.pinchingPointSize = pinchBasePointSize
        case .changed:
            // One point per 8% scale change from starting size, snapped to whole points.
            let deltaSteps = Int(((gesture.scale - 1.0) / 0.08).rounded())
            let nextOffset = min(
                PhoneTerminalStore.maxFontOffset,
                max(PhoneTerminalStore.minFontOffset, pinchBaseOffset + deltaSteps)
            )
            let base = Int(controller.currentScaledDefault.rounded())
            let nextPointSize = max(PhoneTerminalStore.minFontSize, base + nextOffset)
            if controller.pinchingPointSize != nextPointSize {
                controller.pinchingPointSize = nextPointSize
            }
        case .ended:
            if let finalPointSize = controller.pinchingPointSize {
                let base = Int(controller.currentScaledDefault.rounded())
                let finalOffset = min(
                    PhoneTerminalStore.maxFontOffset,
                    max(PhoneTerminalStore.minFontOffset, finalPointSize - base)
                )
                appliedFontSize = finalPointSize
                controller.applyFontPointSize(finalPointSize)
                controller.onFontOffsetChange?(finalOffset)
            }
            controller.pinchingPointSize = nil
        case .cancelled, .failed:
            controller.pinchingPointSize = nil
        default:
            break
        }
    }

    // MARK: - ANSI Replay & Demo Feed

    func loadInitialANSI(_ ansi: String) {
        initialANSIStorage = ansi
        guard !hasLoadedInitial else { return }
        if surface != nil && hasMeasuredLayoutGrid {
            hasLoadedInitial = true
            let data = Data(ansi.utf8)
            surfaceController?.resetRecordedBytes(data)
            session.receiveReplay(data)
        } else {
            pendingANSI = ansi
        }
    }

    func reloadSessionANSI(_ ansi: String) {
        initialANSIStorage = ansi
        hasLoadedInitial = false
        pendingANSI = nil
        if surface != nil && hasMeasuredLayoutGrid {
            hasLoadedInitial = true
            var bytes = Data("\u{1b}[?1049l\u{1b}[3J\u{1b}[2J\u{1b}[H\u{1b}[?25h".utf8)
            let payload = Data(ansi.utf8)
            bytes.append(payload)
            surfaceController?.resetRecordedBytes(payload)
            session.receiveReplay(bytes)
        } else {
            pendingANSI = ansi
        }
    }

    func feedLiveData(_ data: Data) {
        guard !data.isEmpty, surface != nil else { return }
        surfaceController?.recordFeedBytes(data)
        session.receive(data)
        #if DEBUG && targetEnvironment(simulator)
        surfaceController?.onBenchLiveOutput?(data)
        #endif
        (superview as? PhoneGridViewport)?.followCursor()
    }

    private func flushPendingReplay() {
        guard let ansi = pendingANSI, surface != nil, hasMeasuredLayoutGrid else { return }
        pendingANSI = nil
        hasLoadedInitial = true
        let data = Data(ansi.utf8)
        surfaceController?.resetRecordedBytes(data)
        session.receiveReplay(data)
    }

    // MARK: - Layout & Keyboard Observation

    override func layoutSubviews() {
        super.layoutSubviews()
        guard window != nil, !bounds.isEmpty else { return }
        guard surface != nil else {
            reportFailure()
            return
        }
        if bounds.width >= 200 && bounds.height >= 80 {
            fitToSize()
            let expectedMinRows = bounds.height >= 400 ? 18 : 5
            if !hasMeasuredLayoutGrid && lastGrid.columns >= 20 && lastGrid.rows >= expectedMinRows {
                hasMeasuredLayoutGrid = true
            }
        }
        flushPendingReplay()
        if isFirstResponder {
            syncKeyboardGeometryFromAccessoryBar()
        }
    }

    func reportFailure() {
        DispatchQueue.main.async { [weak self] in
            guard let self, self.surfaceController?.view === self else { return }
            self.surfaceController?.detach(blank: true)
            self.surfaceController?.failure = "Can’t display this terminal."
        }
    }

    private func observeKeyboard() {
        let center = NotificationCenter.default
        for name in [
            UIResponder.keyboardWillShowNotification,
            UIResponder.keyboardDidShowNotification,
            UIResponder.keyboardWillChangeFrameNotification,
            UIResponder.keyboardDidChangeFrameNotification,
        ] {
            center.addObserver(
                self,
                selector: #selector(handleKeyboardFrameNotification(_:)),
                name: name,
                object: nil
            )
        }
        center.addObserver(
            self,
            selector: #selector(handleKeyboardDidHide),
            name: UIResponder.keyboardDidHideNotification,
            object: nil
        )
    }

    @objc private func handleKeyboardFrameNotification(_ notification: Notification) {
        guard isFirstResponder, let window else { return }
        if syncKeyboardGeometryFromAccessoryBar() {
            return
        }
        guard let rawFrame = notification.userInfo?[UIResponder.keyboardFrameEndUserInfoKey] as? CGRect else {
            return
        }
        let endInWindow = window.convert(rawFrame, from: nil)
        applyKeyboardTopY(endInWindow.minY, in: window)
    }

    @objc private func handleKeyboardDidHide() {
        // Ignore transient hides during orientation rotation when the responder & accessory bar stay active.
        if isFirstResponder, syncKeyboardGeometryFromAccessoryBar() {
            return
        }
        surfaceController?.isKeyboardVisible = false
        surfaceController?.keyboardBottomPadding = 0
    }

    @discardableResult
    private func syncKeyboardGeometryFromAccessoryBar() -> Bool {
        guard isFirstResponder, let window, accessoryBar.window != nil, !accessoryBar.bounds.isEmpty else {
            return false
        }
        // Convert directly across app & keyboard windows using UIKit's coordinate spaces.
        let barInWindow = accessoryBar.convert(accessoryBar.bounds, to: window)
        return applyKeyboardTopY(barInWindow.minY, in: window)
    }

    @discardableResult
    private func applyKeyboardTopY(_ topY: CGFloat, in window: UIWindow) -> Bool {
        let overlap = max(0, window.bounds.maxY - topY)
        let visible = overlap > 44
        let nextPadding = visible ? max(0, overlap - window.safeAreaInsets.bottom) : 0
        let changed = surfaceController?.isKeyboardVisible != visible
            || abs((surfaceController?.keyboardBottomPadding ?? 0) - nextPadding) > 0.5
        if changed {
            surfaceController?.isKeyboardVisible = visible
            surfaceController?.keyboardBottomPadding = nextPadding
        }
        if changed && visible && isWritable && surfaceController?.isScrolledUp != true {
            DispatchQueue.main.async { [weak self] in
                guard let self, self.isFirstResponder, self.isWritable,
                      self.surfaceController?.view === self, self.surfaceController?.isKeyboardVisible == true,
                      self.surfaceController?.isScrolledUp == false else { return }
                self.fitToSize()
                _ = self.performBindingAction("scroll_to_bottom")
            }
        }
        return visible
    }

    // MARK: - Accessibility

    private var lineIndex: Int?
    private var selectedLine: String?
    private var viewportLines: [String] {
        session.readViewportText()?.components(separatedBy: .newlines) ?? []
    }
    private var currentLine: String? {
        let lines = viewportLines
        guard let index = lineIndex ?? lines.indices.last, lines.indices.contains(index) else { return nil }
        return lines[index]
    }

    func clearSpokenLine() {
        lineIndex = nil
        selectedLine = nil
    }

    private func moveLine(_ delta: Int) -> Bool {
        let lines = viewportLines
        guard !lines.isEmpty else { return false }
        let next = min(lines.count - 1, max(0, (lineIndex ?? (delta < 0 ? lines.count : -1)) + delta))
        selectedLine = nil
        lineIndex = next
        UIAccessibility.post(notification: .announcement, argument: lines[next].isEmpty ? "Blank line" : lines[next])
        return true
    }

    override var accessibilityCustomActions: [UIAccessibilityCustomAction]? {
        get {
            guard !isHidden, window != nil else { return nil }
            if selectedLine != nil {
                return [
                    UIAccessibilityCustomAction(name: "Copy") { [weak self] _ in self?.copySelectedTextToPasteboard() ?? false },
                    UIAccessibilityCustomAction(name: "Cancel") { [weak self] _ in self?.clearSpokenLine(); return true }
                ]
            }
            return [
                UIAccessibilityCustomAction(name: "Previous line") { [weak self] _ in self?.moveLine(-1) ?? false },
                UIAccessibilityCustomAction(name: "Next line") { [weak self] _ in self?.moveLine(1) ?? false },
                UIAccessibilityCustomAction(name: "Select line") { [weak self] _ in
                    guard let self, let line = currentLine, !line.isEmpty else { return false }
                    surfaceController?.clearModifiers()
                    accessoryBar.stopArrowRepeat()
                    cancelMarkedText()
                    selectedLine = line
                    UIAccessibility.post(notification: .announcement, argument: line)
                    return true
                }
            ]
        }
        set {}
    }

    override var accessibilityValue: String? {
        get { isHidden ? nil : lineIndex == nil ? session.readViewportText() : currentLine }
        set {}
    }

    // MARK: - TerminalSurface Delegates

    func terminalDidAttachSurface(_ surface: TerminalSurface) {
        // Unfocused watching sessions must render Ghostty's hollow outline cursor.
        if !isWritable || !isFirstResponder {
            _ = super.resignFirstResponder()
        }
        if bounds.width >= 200 && bounds.height >= 80 {
            fitToSize()
        }
        if autoFocusOnAttach && isWritable && !isFinding && window != nil {
            autoFocusOnAttach = false
            DispatchQueue.main.async { [weak self] in
                guard let self, self.isWritable, !self.isFinding, self.window != nil else { return }
                _ = self.becomeFirstResponder()
            }
        }
    }

    func terminalDidDetachSurface() {}

    private func handleGridResized(columns: Int, rows: Int) {
        guard columns > 0, rows > 0 else { return }
        let changed = lastGrid.columns != columns || lastGrid.rows != rows
        lastGrid = (columns, rows)
        surfaceController?.columns = columns
        surfaceController?.rows = rows
        if changed && isWritable { surfaceController?.scheduleGrid() }
        let expectedMinRows = bounds.height >= 400 ? 18 : 5
        if !hasMeasuredLayoutGrid && bounds.width >= 200 && columns >= 20 && rows >= expectedMinRows {
            hasMeasuredLayoutGrid = true
            flushPendingReplay()
            return
        }
        // Alternate-screen demo fixtures (e.g. htop) have no live host process to respond to SIGWINCH;
        // replay the full frame on grid resize so rows never remain truncated from a smaller pre-layout size.
        if isAlternateScreen && hasLoadedInitial && changed && columns >= 40 && rows >= 18 && !initialANSIStorage.isEmpty {
            let data = Data(initialANSIStorage.utf8)
            surfaceController?.resetRecordedBytes(data)
            session.receiveReplay(data)
            return
        }
        if isWritable && surfaceController?.isScrolledUp != true {
            // Pin the active prompt above the keyboard through rotation and keyboard layout changes.
            DispatchQueue.main.async { [weak self] in
                _ = self?.performBindingAction("scroll_to_bottom")
            }
        }
    }

    func terminalDidResize(columns: Int, rows: Int) {
        handleGridResized(columns: columns, rows: rows)
    }

    private var metrics: TerminalGridMetrics?
    private var fittedHostSize: (target: TerminalSize, points: CGSize)?

    func clearFittedHostSize() {
        fittedHostSize = nil
    }

    private var resolvedScale: CGFloat {
        max(1, window?.screen.nativeScale ?? traitCollection.displayScale)
    }

    func pixelSize(_ size: TerminalSize) -> CGSize? {
        if let fitted = fittedHostSize, fitted.target == size {
            return fitted.points
        }
        guard let metrics, metrics.cellWidthPixels > 0, metrics.cellHeightPixels > 0 else { return nil }
        let scale = resolvedScale
        let widthPx = size.columns * Int(metrics.cellWidthPixels) + 16
        let heightPx = size.rows * Int(metrics.cellHeightPixels) + 8
        return CGSize(
            width: (CGFloat(widthPx) + 0.5) / scale,
            height: (CGFloat(heightPx) + 0.5) / scale
        )
    }

    func fitHost(_ size: TerminalSize) throws {
        guard let viewport = superview as? PhoneGridViewport, surface != nil,
              let currentMetrics = metrics, currentMetrics.cellWidthPixels > 0, currentMetrics.cellHeightPixels > 0 else {
            throw TerminalFailure.invalid
        }
        let scale = resolvedScale
        var widthPx = size.columns * Int(currentMetrics.cellWidthPixels) + 16
        var heightPx = size.rows * Int(currentMetrics.cellHeightPixels) + 8
        for _ in 0..<4 {
            let points = CGSize(
                width: (CGFloat(widthPx) + 0.5) / scale,
                height: (CGFloat(heightPx) + 0.5) / scale
            )
            fittedHostSize = (size, points)
            frame = CGRect(origin: .zero, size: points)
            viewport.contentSize = points
            fitToSize()
            if lastGrid.columns == size.columns && lastGrid.rows == size.rows {
                return
            }
            let cellW = Int((metrics ?? currentMetrics).cellWidthPixels)
            let cellH = Int((metrics ?? currentMetrics).cellHeightPixels)
            let nextW = widthPx + (size.columns - lastGrid.columns) * cellW
            let nextH = heightPx + (size.rows - lastGrid.rows) * cellH
            guard nextW > 0, nextH > 0 else { break }
            widthPx = nextW
            heightPx = nextH
        }
        guard lastGrid.columns == size.columns, lastGrid.rows == size.rows else { throw TerminalFailure.invalid }
    }

    func terminalDidResize(_ size: TerminalGridMetrics) {
        metrics = size
        superview?.setNeedsLayout()
        DispatchQueue.main.async { [weak self] in
            guard let self, self.window != nil, self.surface != nil else { return }
            guard self.surfaceController?.view === self else { return }
            self.surfaceController?.mounted = self.instance
        }
        handleGridResized(columns: Int(size.columns), rows: Int(size.rows))
    }

    func terminalDidUpdateScrollbar(_ scrollbar: TerminalScrollbar) {
        let scrolledUp = scrollbar.total > scrollbar.len && (scrollbar.offset + scrollbar.len) < scrollbar.total
        if surfaceController?.isScrolledUp != scrolledUp {
            surfaceController?.isScrolledUp = scrolledUp
        }
    }

    func terminalDidChangeFocus(_ focused: Bool) {
        guard surfaceController?.view === self else { return }
        if focused { surfaceController?.resumeEvents() }
        else { surfaceController?.stopEvents() }
    }

    func terminalDidRequestClipboardConfirmation(_ request: TerminalClipboardConfirmationRequest) {
        request.respond(allow: false)
    }

    func terminalDidRequestOpenURL(_ url: String, kind: TerminalOpenURLKind) {
        guard kind == .osc8 || kind == .unknown, window?.isKeyWindow == true, !isHidden,
              let controller = surfaceController, controller.view === self, !controller.reviewing,
              controller.pendingPastePreview == nil, let destination = TerminalCodec.link(url) else { return }
        controller.link = destination
    }

    func terminalDidStartSearch(needle: String?) {}
    func terminalDidEndSearch() {}
    func terminalDidUpdateSearchTotal(_ total: Int?) { surfaceController?.searchTotal = total }
    func terminalDidUpdateSearchSelected(_ selected: Int?) { surfaceController?.searchSelected = selected }
}

// MARK: - Native 8-Key Accessory Row (design.md §3C)

/// Flat system input accessory bar above the iOS software keyboard.
/// Exact order: Esc, Tab, Ctrl, Alt, Left, Down, Up, Right.
/// No keycap borders, no pills, no outlines. Eight targets >= 44 x 44 pt.
@MainActor
final class TerminalAccessoryBarView: UIInputView {
    enum KeyID: Int, CaseIterable {
        case esc, tab, ctrl, alt, left, down, up, right
        // Rex-style quick dev keys on the swipeable second page of the accessory bar.
        case ctrlC, ctrlD, ctrlZ, ctrlL, slash, dash, underscore, pipe, tilde, enter

        static let primaryKeys: [KeyID] = [.esc, .tab, .ctrl, .alt, .left, .down, .up, .right]
        static let quickKeys: [KeyID] = [.ctrlC, .ctrlD, .ctrlZ, .ctrlL, .slash, .dash, .underscore, .pipe, .tilde, .enter]

        var isModifier: Bool { self == .ctrl || self == .alt }
        var isArrow: Bool { self == .left || self == .down || self == .up || self == .right }

        var title: String? {
            switch self {
            case .esc: return "Esc"
            case .tab: return "Tab"
            case .ctrl: return "Ctrl"
            case .alt: return "Alt"
            case .ctrlC: return "^C"
            case .ctrlD: return "^D"
            case .ctrlZ: return "^Z"
            case .ctrlL: return "^L"
            case .slash: return "/"
            case .dash: return "-"
            case .underscore: return "_"
            case .pipe: return "|"
            case .tilde: return "~"
            case .enter: return "↵"
            default: return nil
            }
        }

        var symbolName: String? {
            switch self {
            case .left: return "arrow.left"
            case .down: return "arrow.down"
            case .up: return "arrow.up"
            case .right: return "arrow.right"
            default: return nil
            }
        }

        var accessibilityLabel: String {
            switch self {
            case .esc: return "Escape"
            case .tab: return "Tab"
            case .ctrl: return "Control"
            case .alt: return "Alt"
            case .left: return "Left arrow"
            case .down: return "Down arrow"
            case .up: return "Up arrow"
            case .right: return "Right arrow"
            case .ctrlC: return "Control C, interrupt"
            case .ctrlD: return "Control D, end of input"
            case .ctrlZ: return "Control Z, suspend"
            case .ctrlL: return "Control L, clear"
            case .slash: return "Slash"
            case .dash: return "Hyphen"
            case .underscore: return "Underscore"
            case .pipe: return "Pipe"
            case .tilde: return "Tilde"
            case .enter: return "Return"
            }
        }

        var accessibilityIdentifier: String {
            switch self {
            case .esc: return "terminal.key.esc"
            case .tab: return "terminal.key.tab"
            case .ctrl: return "terminal.key.ctrl"
            case .alt: return "terminal.key.alt"
            case .left: return "terminal.key.left"
            case .down: return "terminal.key.down"
            case .up: return "terminal.key.up"
            case .right: return "terminal.key.right"
            case .ctrlC: return "terminal.key.ctrlC"
            case .ctrlD: return "terminal.key.ctrlD"
            case .ctrlZ: return "terminal.key.ctrlZ"
            case .ctrlL: return "terminal.key.ctrlL"
            case .slash: return "terminal.key.slash"
            case .dash: return "terminal.key.dash"
            case .underscore: return "terminal.key.underscore"
            case .pipe: return "terminal.key.pipe"
            case .tilde: return "terminal.key.tilde"
            case .enter: return "terminal.key.enter"
            }
        }

        var quickSequence: String? {
            switch self {
            case .ctrlC: return "\u{03}"
            case .ctrlD: return "\u{04}"
            case .ctrlZ: return "\u{1a}"
            case .ctrlL: return "\u{0c}"
            case .slash: return "/"
            case .dash: return "-"
            case .underscore: return "_"
            case .pipe: return "|"
            case .tilde: return "~"
            case .enter: return "\r"
            default: return nil
            }
        }
    }

    var applicationCursor: () -> Bool = { false }
    var onSendSequence: ((String) -> Void)?
    var onCopy: (() -> Bool)?
    var onPaste: (() -> Void)?
    var onModifiersChanged: ((Bool, Bool) -> Void)?
    var onLayout: (() -> Void)?

    private var ctrlArmed = false
    private var altArmed = false
    private var ctrlHeld = false
    private var altHeld = false
    private var ctrlTouchDownAt: TimeInterval = 0
    private var altTouchDownAt: TimeInterval = 0
    private var ctrlUsedInChord = false
    private var altUsedInChord = false

    private var repeatingArrow: KeyID?
    private var repeatStartTimer: Timer?
    private var repeatTickTimer: Timer?
    private var copyFeedbackTask: Task<Void, Never>?

    private let topHairline = UIView()
    private let scrollView = UIScrollView()
    private let toggleDivider = UIView()
    private let copyButton = UIButton(type: .system)
    private let pasteButton = UIButton(type: .system)
    private let quickToggleButton = UIButton(type: .system)
    private var showingQuickKeys = false
    private var quickPageOriginX: CGFloat = 0
    private var buttons: [KeyID: AccessoryKeyButton] = [:]
    private let selectionHaptic = UISelectionFeedbackGenerator()
    private let feedbackHaptic = UINotificationFeedbackGenerator()

    init() {
        super.init(frame: CGRect(x: 0, y: 0, width: 0, height: 44), inputViewStyle: .keyboard)
        allowsSelfSizing = true
        // Flat raised surface on system keyboard chrome (design.md §3C & §4).
        backgroundColor = .secondarySystemBackground
        topHairline.backgroundColor = .separator
        addSubview(topHairline)

        scrollView.showsHorizontalScrollIndicator = false
        scrollView.showsVerticalScrollIndicator = false
        scrollView.bounces = true
        scrollView.delaysContentTouches = true
        addSubview(scrollView)

        toggleDivider.backgroundColor = .separator
        addSubview(toggleDivider)

        let clipboardCfg = UIImage.SymbolConfiguration(pointSize: 15, weight: .medium)
        copyButton.tintColor = .label
        copyButton.setImage(UIImage(systemName: "doc.on.doc", withConfiguration: clipboardCfg), for: .normal)
        copyButton.accessibilityLabel = "Copy"
        copyButton.accessibilityHint = "Copies selected text, or visible terminal output"
        copyButton.accessibilityIdentifier = "terminal.key.copy"
        copyButton.addTarget(self, action: #selector(handleCopyTap), for: .touchUpInside)
        addSubview(copyButton)

        pasteButton.tintColor = .label
        pasteButton.setImage(UIImage(systemName: "clipboard", withConfiguration: clipboardCfg), for: .normal)
        pasteButton.accessibilityLabel = "Paste"
        pasteButton.accessibilityIdentifier = "terminal.key.paste"
        pasteButton.addTarget(self, action: #selector(handlePasteTap), for: .touchUpInside)
        addSubview(pasteButton)

        quickToggleButton.tintColor = .label
        quickToggleButton.accessibilityIdentifier = "terminal.key.more"
        quickToggleButton.addTarget(self, action: #selector(toggleQuickKeys), for: .touchUpInside)
        addSubview(quickToggleButton)
        updateToggleAppearance()

        for key in KeyID.allCases {
            let btn = AccessoryKeyButton(key: key)
            btn.accessibilityLabel = key.accessibilityLabel
            btn.accessibilityIdentifier = key.accessibilityIdentifier
            wireButton(btn, for: key)
            buttons[key] = btn
            scrollView.addSubview(btn)
        }
        selectionHaptic.prepare()
        feedbackHaptic.prepare()
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) {
        fatalError("init(coder:) has not been implemented")
    }

    override var intrinsicContentSize: CGSize {
        CGSize(width: UIView.noIntrinsicMetric, height: 44)
    }

    override func layoutSubviews() {
        super.layoutSubviews()
        let scale = max(window?.screen.scale ?? traitCollection.displayScale, 1)
        let hairlineHeight = 1.0 / scale
        topHairline.frame = CGRect(x: 0, y: 0, width: bounds.width, height: hairlineHeight)

        let leftSafe = safeAreaInsets.left
        let rightSafe = safeAreaInsets.right
        let safeWidth = max(0, bounds.width - leftSafe - rightSafe)
        let height = bounds.height
        let isLandscape = traitCollection.verticalSizeClass == .compact || bounds.width > 500

        // Pinned Rex-style utility cluster on the trailing edge: Copy, Paste, and quick-keys toggle (44 pt touch targets).
        let utilityButtonWidth: CGFloat = 44
        let copyWidth = utilityButtonWidth
        let pasteWidth = utilityButtonWidth
        let toggleWidth = utilityButtonWidth
        let utilityWidth = copyWidth + pasteWidth + toggleWidth
        let viewportWidth = max(0, safeWidth - utilityWidth)

        scrollView.frame = CGRect(x: leftSafe, y: 0, width: viewportWidth, height: height)
        toggleDivider.frame = CGRect(x: leftSafe + viewportWidth, y: 8, width: hairlineHeight, height: max(0, height - 16))
        copyButton.frame = CGRect(x: leftSafe + viewportWidth, y: 0, width: copyWidth, height: height)
        pasteButton.frame = CGRect(x: leftSafe + viewportWidth + copyWidth, y: 0, width: pasteWidth, height: height)
        quickToggleButton.frame = CGRect(x: leftSafe + viewportWidth + copyWidth + pasteWidth, y: 0, width: toggleWidth, height: height)

        let ordered = KeyID.primaryKeys.compactMap { buttons[$0] }
        let quickOrdered = KeyID.quickKeys.compactMap { buttons[$0] }
        let minContentWidths = ordered.map { btn -> CGFloat in
            max(44, ceil(btn.minimumContentWidth + 12))
        }
        let maxRequiredCell = minContentWidths.max() ?? 44

        var nextPageX: CGFloat = viewportWidth

        if isLandscape {
            // Landscape (design.md §3C): two groups of four aligned toward each thumb, 56 pt per key when space permits.
            let margin: CGFloat = 8
            let preferredKeyWidth: CGFloat = 56
            let keyWidth = max(maxRequiredCell, min(preferredKeyWidth, floor((viewportWidth - margin * 2 - 24) / 8)))
            let groupWidth = keyWidth * 4
            if groupWidth * 2 + margin * 2 <= viewportWidth {
                for i in 0..<4 {
                    ordered[i].frame = CGRect(x: margin + CGFloat(i) * keyWidth, y: 0, width: keyWidth, height: height)
                }
                let trailingStart = viewportWidth - margin - groupWidth
                for i in 0..<4 {
                    ordered[4 + i].frame = CGRect(x: trailingStart + CGFloat(i) * keyWidth, y: 0, width: keyWidth, height: height)
                }
                nextPageX = viewportWidth
            } else {
                var x: CGFloat = 4
                for (index, btn) in ordered.enumerated() {
                    let w = max(44, minContentWidths[index])
                    btn.frame = CGRect(x: x, y: 0, width: w, height: height)
                    x += w
                }
                nextPageX = x + 8
            }
        } else {
            // Portrait: keep every primary key at >= 44 pt and scroll horizontally when narrower than the full row.
            let totalMin = minContentWidths.reduce(0, +)
            if totalMin <= viewportWidth {
                let extraPerKey = (viewportWidth - totalMin) / CGFloat(max(1, ordered.count))
                var x: CGFloat = 0
                for (index, btn) in ordered.enumerated() {
                    let w = minContentWidths[index] + extraPerKey
                    btn.frame = CGRect(x: x, y: 0, width: w, height: height)
                    x += w
                }
                nextPageX = viewportWidth
            } else {
                var x: CGFloat = 4
                for (index, btn) in ordered.enumerated() {
                    let w = max(44, minContentWidths[index])
                    btn.frame = CGRect(x: x, y: 0, width: w, height: height)
                    x += w
                }
                nextPageX = x + 8
            }
        }

        quickPageOriginX = nextPageX
        // Lay out Rex quick-keys right after the primary 8 keys on page 2.
        var quickX = nextPageX + 4
        for btn in quickOrdered {
            let w = max(44, ceil(btn.minimumContentWidth + 16))
            btn.frame = CGRect(x: quickX, y: 0, width: w, height: height)
            quickX += w
        }
        scrollView.isScrollEnabled = showingQuickKeys || nextPageX > viewportWidth
        scrollView.contentSize = CGSize(width: quickX + 4, height: height)
        if showingQuickKeys && scrollView.contentOffset.x < nextPageX - 1 {
            scrollView.setContentOffset(CGPoint(x: nextPageX, y: 0), animated: false)
        }
        onLayout?()
    }

    @objc private func handleCopyTap() {
        let copied = onCopy?() ?? false
        guard copied else {
            feedbackHaptic.notificationOccurred(.warning)
            return
        }
        feedbackHaptic.notificationOccurred(.success)
        let checkCfg = UIImage.SymbolConfiguration(pointSize: 15, weight: .semibold)
        copyButton.setImage(UIImage(systemName: "checkmark", withConfiguration: checkCfg), for: .normal)
        copyButton.tintColor = UIColor(DesignTokens.tintAction)
        copyFeedbackTask?.cancel()
        copyFeedbackTask = Task { @MainActor [weak self] in
            try? await Task.sleep(for: .milliseconds(1100))
            guard !Task.isCancelled, let self else { return }
            let cfg = UIImage.SymbolConfiguration(pointSize: 15, weight: .medium)
            self.copyButton.setImage(UIImage(systemName: "doc.on.doc", withConfiguration: cfg), for: .normal)
            self.copyButton.tintColor = .label
        }
    }

    @objc private func handlePasteTap() {
        selectionHaptic.selectionChanged()
        onPaste?()
    }

    @objc private func toggleQuickKeys() {
        showingQuickKeys.toggle()
        updateToggleAppearance()
        let targetX: CGFloat = showingQuickKeys ? quickPageOriginX : 0
        scrollView.isScrollEnabled = showingQuickKeys || quickPageOriginX > scrollView.bounds.width
        scrollView.setContentOffset(CGPoint(x: targetX, y: 0), animated: !UIAccessibility.isReduceMotionEnabled)
        selectionHaptic.selectionChanged()
    }

    private func updateToggleAppearance() {
        let cfg = UIImage.SymbolConfiguration(pointSize: 13, weight: .semibold)
        let symbol = showingQuickKeys ? "chevron.left.2" : "chevron.right.2"
        quickToggleButton.setImage(UIImage(systemName: symbol, withConfiguration: cfg), for: .normal)
        quickToggleButton.accessibilityLabel = showingQuickKeys ? "Primary terminal keys" : "More terminal keys"
    }

    // MARK: - Modifier State

    func consumeModifiersForNextKey() -> (ctrl: Bool, alt: Bool) {
        let ctrl = ctrlArmed || ctrlHeld
        let alt = altArmed || altHeld
        if ctrlHeld { ctrlUsedInChord = true }
        if altHeld { altUsedInChord = true }
        if ctrlArmed || altArmed {
            ctrlArmed = false
            altArmed = false
            syncModifierAppearance()
        }
        return (ctrl, alt)
    }

    func clearModifiers() {
        let changed = ctrlArmed || altArmed || ctrlHeld || altHeld
        ctrlArmed = false
        altArmed = false
        ctrlHeld = false
        altHeld = false
        ctrlUsedInChord = false
        altUsedInChord = false
        if changed {
            syncModifierAppearance()
        }
    }

    func stopArrowRepeat() {
        repeatingArrow = nil
        repeatStartTimer?.invalidate()
        repeatStartTimer = nil
        repeatTickTimer?.invalidate()
        repeatTickTimer = nil
    }

    private func syncModifierAppearance() {
        let ctrlActive = ctrlArmed || ctrlHeld
        let altActive = altArmed || altHeld
        buttons[.ctrl]?.isArmed = ctrlActive
        buttons[.alt]?.isArmed = altActive
        buttons[.ctrl]?.accessibilityValue = ctrlActive ? "On for next key" : "Off"
        buttons[.alt]?.accessibilityValue = altActive ? "On for next key" : "Off"
        onModifiersChanged?(ctrlActive, altActive)
    }

    // MARK: - Touch Actions

    private func wireButton(_ button: AccessoryKeyButton, for key: KeyID) {
        if key.isModifier {
            button.addTarget(self, action: #selector(modifierTouchDown(_:)), for: .touchDown)
            button.addTarget(self, action: #selector(modifierTouchUpInside(_:)), for: .touchUpInside)
            button.addTarget(self, action: #selector(modifierTouchCancel(_:)), for: [.touchUpOutside, .touchCancel])
        } else if key.isArrow {
            button.addTarget(self, action: #selector(arrowTouchDown(_:)), for: .touchDown)
            button.addTarget(self, action: #selector(arrowTouchEnd(_:)), for: [.touchUpInside, .touchUpOutside, .touchCancel, .touchDragExit])
        } else {
            button.addTarget(self, action: #selector(actionKeyTap(_:)), for: .touchUpInside)
        }
    }

    @objc private func modifierTouchDown(_ sender: AccessoryKeyButton) {
        let now = ProcessInfo.processInfo.systemUptime
        if sender.key == .ctrl {
            ctrlHeld = true
            ctrlTouchDownAt = now
            ctrlUsedInChord = false
        } else if sender.key == .alt {
            altHeld = true
            altTouchDownAt = now
            altUsedInChord = false
        }
        syncModifierAppearance()
    }

    @objc private func modifierTouchUpInside(_ sender: AccessoryKeyButton) {
        let now = ProcessInfo.processInfo.systemUptime
        if sender.key == .ctrl, ctrlHeld {
            let elapsed = now - ctrlTouchDownAt
            let used = ctrlUsedInChord
            ctrlHeld = false
            ctrlUsedInChord = false
            if !used && elapsed < 0.35 {
                ctrlArmed.toggle()
                selectionHaptic.selectionChanged()
                UIAccessibility.post(notification: .announcement, argument: ctrlArmed ? "On for next key" : "Off")
            }
        } else if sender.key == .alt, altHeld {
            let elapsed = now - altTouchDownAt
            let used = altUsedInChord
            altHeld = false
            altUsedInChord = false
            if !used && elapsed < 0.35 {
                altArmed.toggle()
                selectionHaptic.selectionChanged()
                UIAccessibility.post(notification: .announcement, argument: altArmed ? "On for next key" : "Off")
            }
        }
        syncModifierAppearance()
    }

    @objc private func modifierTouchCancel(_ sender: AccessoryKeyButton) {
        if sender.key == .ctrl {
            ctrlHeld = false
            ctrlUsedInChord = false
        } else if sender.key == .alt {
            altHeld = false
            altUsedInChord = false
        }
        syncModifierAppearance()
    }

    @objc private func actionKeyTap(_ sender: AccessoryKeyButton) {
        let mods = consumeModifiersForNextKey()
        let prefix = mods.alt ? "\u{1b}" : ""
        switch sender.key {
        case .esc:
            onSendSequence?("\u{1b}")
        case .tab:
            onSendSequence?(prefix + "\t")
        default:
            if let quick = sender.key.quickSequence {
                selectionHaptic.selectionChanged()
                onSendSequence?(quick)
            }
        }
    }

    @objc private func arrowTouchDown(_ sender: AccessoryKeyButton) {
        stopArrowRepeat()
        let key = sender.key
        let mods = consumeModifiersForNextKey()
        let seq = encodeArrow(key, ctrl: mods.ctrl, alt: mods.alt)
        onSendSequence?(seq)
        repeatingArrow = key
        // Repeat after 350 ms at 12 Hz while held (design.md §3C).
        repeatStartTimer = Timer.scheduledTimer(withTimeInterval: 0.35, repeats: false) { [weak self] _ in
            Task { @MainActor in
                guard let self, self.repeatingArrow == key else { return }
                self.repeatTickTimer = Timer.scheduledTimer(withTimeInterval: 1.0 / 12.0, repeats: true) { [weak self] _ in
                    Task { @MainActor in
                        guard let self, self.repeatingArrow == key else { return }
                        self.onSendSequence?(seq)
                    }
                }
            }
        }
    }

    @objc private func arrowTouchEnd(_ sender: AccessoryKeyButton) {
        stopArrowRepeat()
    }

    private func encodeArrow(_ key: KeyID, ctrl: Bool, alt: Bool) -> String {
        let code: UInt16
        switch key {
        case .left: code = 123
        case .down: code = 125
        case .up: code = 126
        case .right: code = 124
        default: return ""
        }
        return TerminalCodec.key(code, applicationCursor: applicationCursor(), control: ctrl, alt: alt) ?? ""
    }
}

/// One flat, borderless key target in the 8-key accessory bar.
@MainActor
private final class AccessoryKeyButton: UIControl {
    let key: TerminalAccessoryBarView.KeyID

    private let titleLabel = UILabel()
    private let symbolView = UIImageView()
    private let armedFillView = UIView()
    private let underlineView = UIView()
    private let pressOverlay = UIView()

    var isArmed: Bool = false {
        didSet {
            guard isArmed != oldValue else { return }
            updateAppearance()
        }
    }

    var minimumContentWidth: CGFloat {
        if let title = key.title {
            let font = UIFont.systemFont(ofSize: 16, weight: .semibold)
            return (title as NSString).size(withAttributes: [.font: font]).width
        }
        return 22
    }

    init(key: TerminalAccessoryBarView.KeyID) {
        self.key = key
        super.init(frame: .zero)
        isAccessibilityElement = true
        accessibilityTraits = .button

        // Flat raised fill for armed modifier state (no keycap border or pill).
        armedFillView.backgroundColor = .tertiarySystemFill
        armedFillView.isUserInteractionEnabled = false
        armedFillView.isHidden = true
        addSubview(armedFillView)

        pressOverlay.backgroundColor = .tertiarySystemFill
        pressOverlay.alpha = 0
        pressOverlay.isUserInteractionEnabled = false
        addSubview(pressOverlay)

        // 2 pt tinted underline when armed (design.md §3C).
        underlineView.backgroundColor = .systemBlue
        underlineView.isUserInteractionEnabled = false
        underlineView.isHidden = true
        addSubview(underlineView)

        if let title = key.title {
            titleLabel.text = title
            titleLabel.font = UIFont.systemFont(ofSize: 16, weight: .medium)
            titleLabel.textColor = .label
            titleLabel.textAlignment = .center
            titleLabel.isUserInteractionEnabled = false
            addSubview(titleLabel)
        } else if let symbol = key.symbolName {
            let cfg = UIImage.SymbolConfiguration(pointSize: 16, weight: .medium)
            symbolView.image = UIImage(systemName: symbol, withConfiguration: cfg)
            symbolView.tintColor = .label
            symbolView.contentMode = .center
            symbolView.isUserInteractionEnabled = false
            addSubview(symbolView)
        }
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) {
        fatalError("init(coder:) has not been implemented")
    }

    override func accessibilityActivate() -> Bool {
        guard isEnabled else { return false }
        sendActions(for: .touchDown)
        sendActions(for: .touchUpInside)
        return true
    }

    override var isHighlighted: Bool {
        didSet {
            if isHighlighted {
                pressOverlay.alpha = 1
            } else if UIAccessibility.isReduceMotionEnabled {
                pressOverlay.alpha = 0
            } else {
                // 160 ms ease-out fade per design.md §4.
                UIView.animate(withDuration: 0.16, delay: 0, options: [.curveEaseOut, .allowUserInteraction]) {
                    self.pressOverlay.alpha = 0
                }
            }
        }
    }

    override func tintColorDidChange() {
        super.tintColorDidChange()
        updateAppearance()
    }

    override func layoutSubviews() {
        super.layoutSubviews()
        armedFillView.frame = bounds
        pressOverlay.frame = bounds
        titleLabel.frame = bounds
        symbolView.frame = bounds
        let underlineWidth = max(24, min(bounds.width - 14, minimumContentWidth + 6))
        underlineView.frame = CGRect(
            x: (bounds.width - underlineWidth) / 2,
            y: bounds.height - 2,
            width: underlineWidth,
            height: 2
        )
    }

    private func updateAppearance() {
        let accent = tintColor ?? .systemBlue
        armedFillView.isHidden = !isArmed
        underlineView.isHidden = !isArmed
        underlineView.backgroundColor = accent
        if key.title != nil {
            titleLabel.font = UIFont.systemFont(ofSize: 16, weight: isArmed ? .semibold : .medium)
            titleLabel.textColor = isArmed ? accent : .label
        } else {
            symbolView.tintColor = isArmed ? accent : .label
        }
        accessibilityTraits = isArmed ? [.button, .selected] : .button
    }
}
