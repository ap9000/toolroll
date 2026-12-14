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
    var surfaceFailed: Bool = false
    var ctrlArmed: Bool = false
    var altArmed: Bool = false

    @ObservationIgnored weak var view: InteractiveGhosttyView?
    @ObservationIgnored var onUserInput: ((String) -> Void)?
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

    func applyFontPointSize(_ pointSize: Int) {
        let ghosttyPoints = Float(Double(pointSize) * InteractiveTerminalSurface.ghosttyIOSDpiScale)
        _ = view?.performBindingAction("set_font_size:\(ghosttyPoints)")
    }

    func recordFeedBytes(_ data: Data) {
        savedScrollbackBytes.append(data)
    }

    func resetRecordedBytes(_ data: Data) {
        savedScrollbackBytes = data
    }

    func clearScreenLocally() {
        guard let view, !isClearedLocally else { return }
        isClearedLocally = true
        // Hide current screen and scrollback locally without sending clear or Ctrl-L to the host PTY.
        view.session.receiveReplay(Data("\u{1b}[3J\u{1b}[2J\u{1b}[H".utf8))
    }

    func restoreClearedScreen() {
        guard let view, isClearedLocally else { return }
        isClearedLocally = false
        var restore = Data("\u{1b}[3J\u{1b}[2J\u{1b}[H".utf8)
        restore.append(savedScrollbackBytes)
        view.session.receiveReplay(restore)
    }

    func requestPasteFromClipboard() {
        guard let view, view.isWritable else { return }
        clearModifiers()
        let raw = UIPasteboard.general.string ?? ""
        guard !raw.isEmpty else { return }
        if raw.utf8.count > 16 * 1024 {
            pasteRejectedMessage = "Remove control characters or paste less text."
            return
        }
        // Check for disallowed control characters (allow tab \t, LF \n, CR \r after review).
        for scalar in raw.unicodeScalars {
            let v = scalar.value
            if (v < 0x20 && v != 0x09 && v != 0x0A && v != 0x0D) || v == 0x7F {
                pasteRejectedMessage = "Remove control characters or paste less text."
                return
            }
        }
        // Strip embedded bracketed-paste escape sequences.
        let sanitized = raw
            .replacingOccurrences(of: "\u{1b}[200~", with: "")
            .replacingOccurrences(of: "\u{1b}[201~", with: "")
        let needsReview = sanitized.contains("\n") || sanitized.contains("\r") || sanitized.contains("\t")
        if needsReview {
            pendingPastePreview = sanitized
        } else {
            onUserInput?(sanitized)
        }
    }

    func commitReviewedPaste(_ text: String) {
        pendingPastePreview = nil
        guard let view, view.isWritable else { return }
        onUserInput?(text)
    }
}

// MARK: - SwiftUI Representable

struct InteractiveTerminalSurface: UIViewRepresentable {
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
    let controller: TerminalSurfaceController

    @Environment(\.colorScheme) private var scheme
    @Environment(\.toolrollAppearance) private var appearance

    static let ghosttyIOSDpiScale = 72.0 / 96.0
    static let terminalFontFamily: String = {
        let descriptor = CTFontDescriptorCreateWithAttributes([kCTFontFamilyNameAttribute: "SF Mono"] as CFDictionary)
        let matches = CTFontDescriptorCreateMatchingFontDescriptors(descriptor, nil) as? [CTFontDescriptor]
        return (matches?.isEmpty == false) ? "SF Mono" : "Menlo"
    }()

    func makeUIView(context: Context) -> InteractiveGhosttyView {
        let view = InteractiveGhosttyView(frame: .zero)
        controller.view = view
        controller.currentScaledDefault = scaledDefault
        controller.currentFontOffset = fontOffset
        view.surfaceController = controller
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
        let config = buildConfiguration()
        let ghosttyController = TerminalController(configuration: config, theme: TerminalTheme())
        guard ghosttyController.lastConfigurationIssue == nil else {
            view.reportFailure()
            return view
        }
        view.appliedVisualSignature = visualSignature
        view.appliedFontSize = pointSize
        view.controller = ghosttyController
        view.accessibilityIdentifier = "terminal.surface"
        view.isAccessibilityElement = true
        view.accessibilityLabel = "Terminal"
        view.interactions.filter { $0 is UIDropInteraction }.forEach(view.removeInteraction)
        if !isConnecting {
            view.loadInitialANSI(initialANSI)
        }
        return view
    }

    func updateUIView(_ view: InteractiveGhosttyView, context: Context) {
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
                // Re-apply active font size after config reload.
                controller.applyFontPointSize(pointSize)
            }
        }

        // Update font size smoothly without rebuilding the surface.
        if view.appliedFontSize != pointSize, controller.pinchingPointSize == nil {
            view.appliedFontSize = pointSize
            controller.applyFontPointSize(pointSize)
        }

        // Handle session swap cleanly.
        if view.sessionID != sessionID {
            view.sessionID = sessionID
            if !isConnecting {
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

    static func dismantleUIView(_ view: InteractiveGhosttyView, coordinator: ()) {
        view.accessoryBar.stopArrowRepeat()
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
        let bgColor: Color = direction == .insetWorkspace ? DesignTokens.surfaceCell : colors.terminalBackground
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
    /// Keep InMemoryTerminalSession.write a sink in every state (design.md §6 Ghostty boundary).
    let session = InMemoryTerminalSession(write: { _ in }, resize: { _ in })

    weak var surfaceController: TerminalSurfaceController?
    var isWritable: Bool = false {
        didSet {
            if isWritable != oldValue {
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
        bar.onSendSequence = { [weak self] seq in
            self?.emitExplicitInput(seq)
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
        let acquired = super.becomeFirstResponder()
        if acquired {
            surfaceController?.isKeyboardVisible = true
        }
        return acquired
    }

    @discardableResult
    override func resignFirstResponder() -> Bool {
        accessoryBar.stopArrowRepeat()
        accessoryBar.clearModifiers()
        let resigned = super.resignFirstResponder()
        surfaceController?.isKeyboardVisible = false
        surfaceController?.keyboardBottomPadding = 0
        return resigned
    }

    override func didMoveToWindow() {
        super.didMoveToWindow()
        if window != nil, autoFocusOnAttach, isWritable, !isFinding, !isFirstResponder {
            autoFocusOnAttach = false
            DispatchQueue.main.async { [weak self] in
                guard let self, self.isWritable, !self.isFinding, self.window != nil else { return }
                _ = self.becomeFirstResponder()
            }
        }
    }

    // MARK: - Direct Input Interception (never via InMemoryTerminalSession.write)

    override func insertText(_ text: String) {
        guard isWritable, !isFinding, !text.isEmpty else { return }
        let mods = accessoryBar.consumeModifiersForNextKey()
        if text == "\n" || text == "\r" {
            let prefix = mods.alt ? "\u{1b}" : ""
            emitExplicitInput(prefix + "\r")
            return
        }
        if mods.ctrl || mods.alt {
            if let encoded = encodeModifiedText(text, ctrl: mods.ctrl, alt: mods.alt) {
                emitExplicitInput(encoded)
            } else {
                UIAccessibility.post(notification: .announcement, argument: "Key combination unavailable")
            }
            return
        }
        emitExplicitInput(text)
    }

    override func deleteBackward() {
        guard isWritable, !isFinding else { return }
        let mods = accessoryBar.consumeModifiersForNextKey()
        let prefix = mods.alt ? "\u{1b}" : ""
        let del = mods.ctrl ? "\u{08}" : "\u{7f}"
        emitExplicitInput(prefix + del)
    }

    private func encodeModifiedText(_ text: String, ctrl: Bool, alt: Bool) -> String? {
        guard text.unicodeScalars.count == 1, let scalar = text.unicodeScalars.first else {
            return nil
        }
        let meta = alt ? "\u{1b}" : ""
        if ctrl {
            let raw = scalar.value
            let key: UInt32 = (97...122).contains(raw) ? raw - 32 : raw
            switch key {
            case 32, 50: return meta + "\u{00}"
            case 51: return meta + "\u{1b}"
            case 52: return meta + "\u{1c}"
            case 53: return meta + "\u{1d}"
            case 54: return meta + "\u{1e}"
            case 55, 45, 47: return meta + "\u{1f}"
            case 56, 63: return meta + "\u{7f}"
            case 64...95:
                if let u = UnicodeScalar(key & 31) {
                    return meta + String(u)
                }
                return nil
            default:
                return nil
            }
        }
        if alt, (0x20...0x7E).contains(scalar.value) {
            return "\u{1b}" + text
        }
        return nil
    }

    private func emitExplicitInput(_ encoded: String) {
        guard isWritable, !isFinding, !encoded.isEmpty else { return }
        surfaceController?.onUserInput?(encoded)
    }

    // MARK: - Edit Menu (Select, Copy, Paste)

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
        guard isWritable else { return [] }
        var items: [UIMenuElement] = []
        if UIPasteboard.general.hasStrings {
            items.append(UIAction(title: "Paste", image: UIImage(systemName: "doc.on.clipboard")) { [weak self] _ in
                self?.surfaceController?.requestPasteFromClipboard()
            })
        }
        return items
    }

    override func touchSelectionMenuItems(for context: TerminalTouchSelectionMenuContext) -> [UIMenuElement] {
        var items: [UIMenuElement] = [
            UIAction(title: "Copy", image: UIImage(systemName: "doc.on.doc")) { [weak self] _ in
                _ = self?.copySelectedTextToPasteboard()
            }
        ]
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
            pinchBasePointSize = max(DemoTerminalStore.minFontSize, base + pinchBaseOffset)
            controller.pinchingPointSize = pinchBasePointSize
        case .changed:
            // One point per 8% scale change from starting size, snapped to whole points.
            let deltaSteps = Int(((gesture.scale - 1.0) / 0.08).rounded())
            let nextOffset = min(
                DemoTerminalStore.maxFontOffset,
                max(DemoTerminalStore.minFontOffset, pinchBaseOffset + deltaSteps)
            )
            let base = Int(controller.currentScaledDefault.rounded())
            let nextPointSize = max(DemoTerminalStore.minFontSize, base + nextOffset)
            if controller.pinchingPointSize != nextPointSize {
                controller.pinchingPointSize = nextPointSize
            }
        case .ended:
            if let finalPointSize = controller.pinchingPointSize {
                let base = Int(controller.currentScaledDefault.rounded())
                let finalOffset = min(
                    DemoTerminalStore.maxFontOffset,
                    max(DemoTerminalStore.minFontOffset, finalPointSize - base)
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
            self.surfaceController?.surfaceFailed = true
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
        if visible && isWritable && surfaceController?.isScrolledUp != true {
            DispatchQueue.main.async { [weak self] in
                guard let self else { return }
                self.fitToSize()
                _ = self.performBindingAction("scroll_to_bottom")
            }
        }
        return visible
    }

    // MARK: - Accessibility

    override var accessibilityValue: String? {
        get { session.readViewportText() }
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

    func terminalDidResize(_ size: TerminalGridMetrics) {
        handleGridResized(columns: Int(size.columns), rows: Int(size.rows))
    }

    func terminalDidUpdateScrollbar(_ scrollbar: TerminalScrollbar) {
        let scrolledUp = scrollbar.total > scrollbar.len && (scrollbar.offset + scrollbar.len) < scrollbar.total
        if surfaceController?.isScrolledUp != scrolledUp {
            surfaceController?.isScrolledUp = scrolledUp
        }
    }

    func terminalDidChangeFocus(_ focused: Bool) {}

    func terminalDidRequestClipboardConfirmation(_ request: TerminalClipboardConfirmationRequest) {
        request.respond(allow: false)
    }

    func terminalDidRequestOpenURL(_ url: String, kind: TerminalOpenURLKind) {}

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

        var isModifier: Bool { self == .ctrl || self == .alt }
        var isArrow: Bool { self == .left || self == .down || self == .up || self == .right }

        var title: String? {
            switch self {
            case .esc: return "Esc"
            case .tab: return "Tab"
            case .ctrl: return "Ctrl"
            case .alt: return "Alt"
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
            }
        }
    }

    var onSendSequence: ((String) -> Void)?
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

    private let topHairline = UIView()
    private let scrollView = UIScrollView()
    private var buttons: [KeyID: AccessoryKeyButton] = [:]
    private let selectionHaptic = UISelectionFeedbackGenerator()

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
        scrollView.delaysContentTouches = false
        addSubview(scrollView)

        for key in KeyID.allCases {
            let btn = AccessoryKeyButton(key: key)
            btn.accessibilityLabel = key.accessibilityLabel
            btn.accessibilityIdentifier = key.accessibilityIdentifier
            wireButton(btn, for: key)
            buttons[key] = btn
            scrollView.addSubview(btn)
        }
        selectionHaptic.prepare()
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
        scrollView.frame = CGRect(x: leftSafe, y: 0, width: safeWidth, height: height)

        let isLandscape = traitCollection.verticalSizeClass == .compact || bounds.width > 500
        let ordered = KeyID.allCases.compactMap { buttons[$0] }
        let minContentWidths = ordered.map { max(44, ceil($0.minimumContentWidth + 12)) }
        let maxRequiredCell = minContentWidths.max() ?? 44

        if isLandscape {
            // Landscape: two groups of four aligned toward each thumb, 56 pt per key when space permits.
            let margin: CGFloat = 8
            let preferredKeyWidth: CGFloat = 56
            let keyWidth = max(maxRequiredCell, min(preferredKeyWidth, floor((safeWidth - margin * 2 - 24) / 8)))
            let groupWidth = keyWidth * 4
            if groupWidth * 2 + margin * 2 <= safeWidth {
                scrollView.isScrollEnabled = false
                scrollView.contentSize = CGSize(width: safeWidth, height: height)
                for i in 0..<4 {
                    ordered[i].frame = CGRect(x: margin + CGFloat(i) * keyWidth, y: 0, width: keyWidth, height: height)
                }
                let trailingStart = safeWidth - margin - groupWidth
                for i in 0..<4 {
                    ordered[4 + i].frame = CGRect(x: trailingStart + CGFloat(i) * keyWidth, y: 0, width: keyWidth, height: height)
                }
                onLayout?()
                return
            }
        }

        // Portrait (design.md §3C):
        // At 402 pt with 8 pt end margins -> 48.25 pt per key.
        // At 375 pt -> 44.875 pt per key.
        // Reduce margins to zero down to 352 pt.
        // Below 352 pt or when labels outgrow a cell -> horizontal scrolling row sized to contents.
        let margin = max(0, min(8, (safeWidth - 352) / 2))
        let equalWidth = (safeWidth - margin * 2) / 8
        if safeWidth >= 352 && equalWidth >= maxRequiredCell {
            scrollView.isScrollEnabled = false
            scrollView.contentSize = CGSize(width: safeWidth, height: height)
            for (index, btn) in ordered.enumerated() {
                let x = margin + CGFloat(index) * equalWidth
                btn.frame = CGRect(x: x, y: 0, width: equalWidth, height: height)
            }
        } else {
            scrollView.isScrollEnabled = true
            var x: CGFloat = 4
            for (index, btn) in ordered.enumerated() {
                let w = max(44, minContentWidths[index])
                btn.frame = CGRect(x: x, y: 0, width: w, height: height)
                x += w
            }
            scrollView.contentSize = CGSize(width: x + 4, height: height)
        }
        onLayout?()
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
            button.addTarget(self, action: #selector(modifierTouchUp(_:)), for: [.touchUpInside, .touchUpOutside, .touchCancel])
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

    @objc private func modifierTouchUp(_ sender: AccessoryKeyButton) {
        let now = ProcessInfo.processInfo.systemUptime
        if sender.key == .ctrl {
            let elapsed = now - ctrlTouchDownAt
            let used = ctrlUsedInChord
            ctrlHeld = false
            ctrlUsedInChord = false
            if !used && elapsed < 0.35 {
                ctrlArmed.toggle()
                selectionHaptic.selectionChanged()
                UIAccessibility.post(notification: .announcement, argument: ctrlArmed ? "On for next key" : "Off")
            }
        } else if sender.key == .alt {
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

    @objc private func actionKeyTap(_ sender: AccessoryKeyButton) {
        let mods = consumeModifiersForNextKey()
        let prefix = mods.alt ? "\u{1b}" : ""
        switch sender.key {
        case .esc:
            onSendSequence?("\u{1b}")
        case .tab:
            onSendSequence?(prefix + "\t")
        default:
            break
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
        let final: String
        switch key {
        case .left: final = "D"
        case .down: final = "B"
        case .up: final = "A"
        case .right: final = "C"
        default: return ""
        }
        let mod = 1 + (alt ? 2 : 0) + (ctrl ? 4 : 0)
        if mod > 1 {
            return "\u{1b}[1;\(mod)\(final)"
        }
        return "\u{1b}[\(final)"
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
