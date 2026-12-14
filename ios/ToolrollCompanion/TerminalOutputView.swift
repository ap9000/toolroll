import CoreText
import GhosttyTerminal
import SwiftUI
import ToolrollCompanionCore
import ToolrollSharedUI
import UIKit

/// The watch owns the records. This view has no connection or run controls.
struct TerminalOutputView: View {
    let output: WatchOutput
    let phase: LiveWatchView.Phase
    let showActivity: () -> Void

    @Environment(\.colorScheme) private var scheme
    @Environment(\.toolrollAppearance) private var appearance
    @ScaledMetric(relativeTo: .callout) private var pointSize = 13.0
    @State private var search = OutputSearch()
    @State private var finding = false
    @FocusState private var editing: Bool

    var body: some View {
        VStack(spacing: 0) {
            if search.failed {
                ContentUnavailableView {
                    Label("Can’t display output", systemImage: "exclamationmark.triangle")
                } actions: {
                    Button("Show Activity", action: showActivity)
                }
            } else if output.offset == 0 {
                switch phase {
                case .watching: Text("No output yet")
                case .finished: Text("No output recorded")
                case .connecting, .failed: Color.clear // The watch header owns status and Retry.
                }
            } else {
                if finding { findBar }
                let config = configuration
                OutputSurface(output: output, configuration: config, search: search)
                    .id(config)
                    .clipped()
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .foregroundStyle(ToolrollTheme.terminalInk)
        .background(ToolrollTheme.terminalBg)
        .toolbar {
            if !finding && !search.failed && output.offset > 0 {
                ToolbarItem(placement: .topBarLeading) {
                    Button("Find in output", systemImage: "magnifyingglass") {
                        finding = true
                        editing = true
                    }
                    .keyboardShortcut("f", modifiers: .command)
                }
            }
        }
    }

    private var findBar: some View {
        HStack(spacing: 0) {
            TextField("Find in output", text: $search.needle)
                .focused($editing)
                .textInputAutocapitalization(.never)
                .autocorrectionDisabled()
                .submitLabel(.search)
                .onSubmit { search.next() }
                .onChange(of: search.needle) { search.update() }
                .frame(minHeight: DesignTokens.targetTouch)
            if let count = search.total, !search.needle.isEmpty {
                Text(search.selected.map { "\($0 + 1)/\(count)" } ?? "\(count)")
                    .font(.caption.monospacedDigit())
                    .foregroundStyle(.secondary)
                    .fixedSize()
            }
            Button("Previous match", systemImage: "chevron.up") { search.previous() }
                .disabled(search.total == nil || search.total == 0)
            Button("Next match", systemImage: "chevron.down") { search.next() }
                .disabled(search.total == nil || search.total == 0)
            Button("Close Find", systemImage: "xmark") {
                search.close()
                finding = false
            }
            .keyboardShortcut(.cancelAction)
        }
        .labelStyle(.iconOnly)
        .buttonStyle(FindButtonStyle())
        .padding(.leading, 16)
        .padding(.trailing, 4)
    }

    private struct FindButtonStyle: ButtonStyle {
        @Environment(\.isEnabled) private var enabled

        func makeBody(configuration: Configuration) -> some View {
            configuration.label
                .frame(width: DesignTokens.targetTouch, height: DesignTokens.targetTouch)
                .contentShape(Rectangle())
                .opacity(!enabled ? 0.35 : configuration.isPressed ? 0.5 : 1)
        }
    }

    private static let ghosttyIOSDpiScale = 72.0 / 96.0
    private static let terminalFontFamily: String = {
        let descriptor = CTFontDescriptorCreateWithAttributes([kCTFontFamilyNameAttribute: "SF Mono"] as CFDictionary)
        let matches = CTFontDescriptorCreateMatchingFontDescriptors(descriptor, nil) as? [CTFontDescriptor]
        return (matches?.isEmpty == false) ? "SF Mono" : "Menlo"
    }()

    private var configuration: TerminalConfiguration {
        let colors = appearance.model.value.palette.colors
        let traits = UITraitCollection(userInterfaceStyle: scheme == .dark ? .dark : .light)
        func hex(_ color: Color) -> String {
            let resolved = UIColor(color).resolvedColor(with: traits)
            var r: CGFloat = 0, g: CGFloat = 0, b: CGFloat = 0
            resolved.getRed(&r, green: &g, blue: &b, alpha: nil)
            let rgb = [r, g, b].map { Int((min(1, max(0, $0)) * 255).rounded()) }
            return String(format: "#%02X%02X%02X", rgb[0], rgb[1], rgb[2])
        }
        return TerminalConfiguration { builder in
            builder.withFontFamily(Self.terminalFontFamily)
            builder.withFontSize(Float(pointSize * Self.ghosttyIOSDpiScale))
            builder.withBackground(hex(colors.terminalBackground))
            builder.withForeground(hex(colors.terminalForeground))
            builder.withCursorColor(hex(colors.terminalCursor))
            builder.withCursorStyleBlink(false)
            builder.withSelectionBackground(hex(colors.terminalSelection))
            builder.withSelectionForeground(hex(colors.terminalForeground))
            builder.withMinimumContrast(4.5)
            for (index, color) in colors.terminalAnsi.enumerated() {
                builder.withPalette(index, color: hex(color))
            }
            builder.withCustom("window-padding-x", "12")
            builder.withCustom("scrollback-limit", "10000000")
            builder.withCustom("keybind", "clear")
            builder.withCustom("copy-on-select", "false")
            builder.withCustom("clipboard-read", "deny")
            builder.withCustom("clipboard-write", "deny")
        }
    }
}

@MainActor @Observable
private final class OutputSearch {
    var needle = ""
    var selected: Int?
    var total: Int?
    var failed = false
    @ObservationIgnored weak var view: ReadOnlyTerminal?

    func update() {
        selected = nil
        total = nil
        _ = view?.surface?.performBindingAction("search:\(needle)")
    }

    func previous() { _ = view?.surface?.performBindingAction("navigate_search:previous") }
    func next() { _ = view?.surface?.performBindingAction("navigate_search:next") }

    func close() {
        needle = ""
        selected = nil
        total = nil
        _ = view?.surface?.performBindingAction("end_search")
    }
}

private struct OutputSurface: UIViewRepresentable {
    let output: WatchOutput
    let configuration: TerminalConfiguration
    let search: OutputSearch

    func makeUIView(context: Context) -> ReadOnlyTerminal {
        let view = ReadOnlyTerminal(frame: .zero)
        search.view = view
        view.search = search
        view.delegate = view
        view.configuration = TerminalSurfaceOptions(backend: .inMemory(view.session), scrollBehavior: .restsAnywhere)
        // The wrapper otherwise applies its default theme over our resolved colors.
        let controller = TerminalController(configuration: configuration, theme: TerminalTheme())
        guard controller.lastConfigurationIssue == nil else {
            view.reportFailure()
            return view
        }
        view.controller = controller
        view.accessibilityIdentifier = "watch.output"
        view.isAccessibilityElement = true
        view.accessibilityLabel = "Agent output"
        view.accessibilityTraits = .staticText
        view.interactions.filter { $0 is UIDropInteraction }.forEach(view.removeInteraction)
        return view
    }

    func updateUIView(_ view: ReadOnlyTerminal, context: Context) {
        view.display(output)
    }

    static func dismantleUIView(_ view: ReadOnlyTerminal, coordinator: ()) {
        view.delegate = nil
        view.search = nil
        view.controller = nil
        view.session.discardPendingOutput()
    }
}

private final class ReadOnlyTerminal: UITerminalView, TerminalSurfaceSearchDelegate,
    TerminalSurfaceClipboardConfirmationDelegate, TerminalSurfaceOpenURLDelegate {
    // All encoded keys, automatic replies, pointer, focus and resize events end here.
    let session = InMemoryTerminalSession(write: { _ in }, resize: { _ in })
    weak var search: OutputSearch?
    private var offset = 0
    private var pending: WatchOutput?

    override var canBecomeFirstResponder: Bool { false }
    override func toggleSoftwareKeyboard() {}
    override func paste(_ sender: Any?) {}
    override func canPerformAction(_ action: Selector, withSender sender: Any?) -> Bool {
        action == #selector(copy(_:)) && super.canPerformAction(action, withSender: sender)
    }

    override func touchMenuItems(for context: TerminalTouchMenuContext) -> [UIMenuElement] { [] }

    override func touchSelectionMenuItems(for context: TerminalTouchSelectionMenuContext) -> [UIMenuElement] {
        [UIAction(title: "Copy", image: UIImage(systemName: "doc.on.doc")) { [weak self] _ in
            self?.copySelectedTextToPasteboard()
        }]
    }

    func terminalDidRequestClipboardConfirmation(_ request: TerminalClipboardConfirmationRequest) {
        request.respond(allow: false)
    }

    func terminalDidRequestOpenURL(_ url: String, kind: TerminalOpenURLKind) {}

    override var accessibilityValue: String? {
        get { session.readViewportText() }
        set {}
    }

    override func layoutSubviews() {
        super.layoutSubviews()
        guard window != nil, !bounds.isEmpty else { return }
        guard surface != nil else {
            reportFailure()
            return
        }
        if let pending { display(pending) }
    }

    func reportFailure() {
        DispatchQueue.main.async { [weak self] in
            guard let self, search?.view === self else { return }
            search?.failed = true
        }
    }

    func display(_ output: WatchOutput) {
        guard surface != nil else {
            pending = output
            return
        }
        pending = nil
        guard offset != output.offset else { return }
        let firstReplay = offset == 0
        if firstReplay {
            session.setOutputBacklogHandler(highWater: 512 * 1024, lowWater: 128 * 1024) { [weak self] busy in
                guard !busy else { return }
                DispatchQueue.main.async {
                    if let self, let pending = self.pending { self.display(pending) }
                }
            }
        }
        if session.pendingOutputByteCount >= 512 * 1024 {
            pending = output
            return
        }
        var bytes = firstReplay ? Data("\u{1b}[?25l".utf8) : Data() // Hide the input cursor.
        bytes.append(output.replay(after: offset))
        session.receiveReplay(bytes)
        offset = output.offset
        if firstReplay, search?.needle.isEmpty == false {
            DispatchQueue.main.async { [weak self] in
                guard let self, search?.view === self else { return }
                search?.update()
            }
        }
    }

    func terminalDidStartSearch(needle: String?) {}
    func terminalDidEndSearch() {}
    func terminalDidUpdateSearchTotal(_ total: Int?) { search?.total = total }
    func terminalDidUpdateSearchSelected(_ selected: Int?) { search?.selected = selected }
}
