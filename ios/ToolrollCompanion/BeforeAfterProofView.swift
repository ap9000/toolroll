import SwiftUI
import ToolrollCompanionCore
import ToolrollSharedUI

/// Both pictures of one comparison and what changed between them, read through the same cache as every screenshot.
@MainActor
@Observable
final class ProofPictures {
    enum Picture {
        case none, loading, failed, ready(UIImage)

        var image: UIImage? { if case .ready(let image) = self { image } else { nil } }
        var isFailed: Bool { if case .failed = self { true } else { false } }
    }

    private(set) var before = Picture.none
    private(set) var after = Picture.none
    private(set) var difference: ProofDifference?

    subscript(side: ProofSide) -> Picture { side == .before ? before : after }
    var comparable: Bool { before.image != nil && after.image != nil }

    func load(_ comparison: ResultComparison, appState: CompanionAppState, task: String, scope: String?) async {
        difference = nil
        before = comparison.before == nil ? .none : .loading
        after = comparison.after == nil ? .none : .loading
        async let first: Void = read(comparison.before, appState: appState, task: task, scope: scope) { self.before = $0 }
        async let second: Void = read(comparison.after, appState: appState, task: task, scope: scope) { self.after = $0 }
        _ = await (first, second)
        guard !Task.isCancelled, let old = before.image?.cgImage, let new = after.image?.cgImage else { return }
        let found = await Task.detached(priority: .userInitiated) { ProofDifference.compare(before: old, after: new) }.value
        if !Task.isCancelled { difference = found }
    }

    private func read(_ side: ResultComparison.Side?, appState: CompanionAppState, task: String, scope: String?, set: @MainActor (Picture) -> Void) async {
        guard let side else { return }
        do {
            let image = try await ResultImages.shared.load(side.shot, run: side.run, appState: appState, task: task, scope: scope)
            if !Task.isCancelled { set(.ready(image)) }
        } catch {
            if !Task.isCancelled { set(.failed) }
        }
    }
}

/// A result's before and after, on the page: After at full width, Before while a finger holds it.
struct BeforeAfterProofView: View {
    let appState: CompanionAppState
    let task: String
    let scope: String?
    let comparisons: [ResultComparison]

    @State private var pictures = ProofPictures()
    @State private var holding = false
    @State private var showsBefore = false
    @State private var lens = false
    @State private var inspecting = false
    @State private var attempt = 0
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    /// The tallest the picture gets for its width: a phone's whole screen would push the decision off the page.
    private static let tallest = 1.25

    var body: some View {
        if let comparison = comparisons.first {
            VStack(alignment: .leading, spacing: 10) {
                SectionLabel("Before and after")
                if let title = comparison.title {
                    Text(verbatim: title).font(.subheadline.weight(.medium)).foregroundStyle(ToolrollTheme.ink)
                }
                picture(comparison)
                controls
                // Under the buttons, so nothing moves beneath a finger when the lens adds its line.
                ProofFacts(comparison: comparison, pictures: pictures, showsChange: lens) { attempt += 1 }
            }
            .frame(maxWidth: 560, alignment: .leading)
            .task(id: attempt) { await pictures.load(comparison, appState: appState, task: task, scope: scope) }
            .sensoryFeedback(trigger: holding) { _, now in now ? .impact(flexibility: .rigid) : .impact(flexibility: .soft, intensity: 0.6) }
            .onDisappear { holding = false }
            .fullScreenCover(isPresented: $inspecting) {
                BeforeAfterInspector(appState: appState, task: task, scope: scope, comparisons: comparisons)
            }
        }
    }

    /// The side on screen. With one picture, always that one.
    private var side: ProofSide {
        if pictures.comparable { return holding || showsBefore ? .before : .after }
        if case .none = pictures.after { return .before }
        return .after
    }

    private func picture(_ comparison: ResultComparison) -> some View {
        let shown = pictures[side].image
        let ratio = (pictures.after.image ?? pictures.before.image).map { $0.size.height / max(1, $0.size.width) } ?? Self.tallest
        return Color.clear
            .aspectRatio(1 / min(ratio, Self.tallest), contentMode: .fit)
            .overlay(alignment: .top) {
                GeometryReader { window in
                    let down = ProofLayout.scroll(picture: window.size.width * ratio, window: window.size.height, rows: pictures.difference?.rows)
                    ZStack(alignment: .top) {
                        // Both stay drawn, so the swap has nothing to decode.
                        ForEach([ProofSide.before, .after], id: \.self) { one in
                            if let image = pictures[one].image {
                                Image(uiImage: image).resizable()
                                    .frame(width: window.size.width, height: window.size.width * image.size.height / max(1, image.size.width))
                                    .opacity(one == side ? 1 : 0)
                            }
                        }
                        if lens, let heatmap = pictures.difference?.heatmap {
                            ProofHighlight(heatmap: heatmap).frame(width: window.size.width, height: window.size.width * ratio)
                        }
                    }
                    .offset(y: -down)
                    .animation(reduceMotion ? nil : .smooth(duration: 0.3), value: down)
                }
            }
            .background(ToolrollTheme.raised)
            .overlay { if shown == nil, !pictures[side].isFailed { ProgressView() } }
            .overlay { if pictures[side].isFailed { Image(systemName: "photo").font(.title).foregroundStyle(ToolrollTheme.muted) } }
            .overlay(alignment: .bottom) { if shown != nil { cue } }
            .clipShape(RoundedRectangle(cornerRadius: 12, style: .continuous))
            .overlay(RoundedRectangle(cornerRadius: 12, style: .continuous).strokeBorder(ToolrollTheme.hairline, lineWidth: 1))
            .accessibilityHidden(true)
            // Spoken for by the surface, whose frame is the picture as cropped.
            .overlay {
                ProofHoldSurface(canHold: pictures.comparable, onHold: { holding = $0 }, onTap: { inspecting = true })
                    .accessibilityElement(children: .ignore)
                    .accessibilityLabel(["Screenshot", comparison.title].compactMap { $0 }.joined(separator: ": "))
                    .accessibilityValue(shown == nil ? "" : side.rawValue)
                    .accessibilityHint("Opens it full screen")
                    .accessibilityAddTraits([.isImage, .isButton])
                    .accessibilityIdentifier("proof.picture")
                    .accessibilityAction { inspecting = true }
                    .accessibilityActions {
                        if pictures.comparable { Button(showsBefore ? "Show after" : "Show before") { show(before: !showsBefore) } }
                    }
            }
    }

    private var cue: some View {
        ViewThatFits(in: .horizontal) {
            HStack(alignment: .bottom) { ProofTag(side: side); Spacer(minLength: 8); holdCue }
            VStack(alignment: .leading, spacing: 6) { holdCue; ProofTag(side: side) }.frame(maxWidth: .infinity, alignment: .leading)
        }
        .padding(10)
    }

    @ViewBuilder private var holdCue: some View {
        if pictures.comparable, side == .after {
            Text("Hold for Before").modifier(ProofTagStyle(strong: false))
        }
    }

    private var controls: some View {
        ViewThatFits(in: .horizontal) {
            HStack(spacing: 8) { switches; Spacer(minLength: 0); inspect }
            VStack(alignment: .leading, spacing: 8) { switches; inspect }
        }
    }

    @ViewBuilder private var switches: some View {
        if comparisons.first?.missing == nil {
            Group {
                ProofSwitch(title: "Show before", isOn: Binding(get: { showsBefore }, set: { show(before: $0) }))
                ProofSwitch(title: "Diff lens", isOn: $lens)
                    .accessibilityHint("Highlights what changed")
            }
            .disabled(!pictures.comparable)
        }
    }

    private var inspect: some View {
        Button("Inspect") { inspecting = true }
            .buttonStyle(ThemeButtonStyle(.secondary, expand: false))
            .accessibilityHint(comparisons.count > 1 ? "Opens \(comparisons.count) comparisons full screen" : "Opens it full screen")
    }

    private func show(before: Bool) {
        showsBefore = before
        AccessibilityNotification.Announcement("Showing \(before ? "before" : "after")").post()
    }
}

/// What the check says about the two pictures, how much changed, and anything missing. Shared by the page and the
/// full screen.
private struct ProofFacts: View {
    let comparison: ResultComparison
    let pictures: ProofPictures
    let showsChange: Bool
    let retry: () -> Void

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            if let words = comparison.words {
                Label { Text(verbatim: words).foregroundStyle(ToolrollTheme.ink) } icon: { standing }
                    .fixedSize(horizontal: false, vertical: true)
            }
            if let missing = comparison.missing { Text(missing) }
            if showsChange, let summary = pictures.difference?.summary { Text(summary).monospacedDigit() }
            if pictures.before.isFailed || pictures.after.isFailed {
                Button(action: retry) { Label(failure, systemImage: "arrow.clockwise").frame(minHeight: 44) }
                    .foregroundStyle(ToolrollTheme.ink)
            }
        }
        .font(.footnote)
        .foregroundStyle(ToolrollTheme.muted)
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    @ViewBuilder private var standing: some View {
        switch comparison.standing {
        case .passes: Image(systemName: "checkmark").foregroundStyle(ToolrollTheme.success)
        case .fails: Image(systemName: "exclamationmark.triangle").foregroundStyle(ToolrollTheme.danger)
        case .unsettled: Image(systemName: "exclamationmark.circle").foregroundStyle(ToolrollTheme.muted)
        }
    }

    private var failure: String {
        switch (pictures.before.isFailed, pictures.after.isFailed) {
        case (true, true): "Couldn't load the screenshots. Try again"
        case (true, false): "Couldn't load the before screenshot. Try again"
        default: "Couldn't load the after screenshot. Try again"
        }
    }
}

/// Every comparison full screen, in the three ways to compare. One zoom moves both sides.
struct BeforeAfterInspector: View {
    let appState: CompanionAppState
    let task: String
    let scope: String?
    let comparisons: [ResultComparison]

    @State private var index = 0
    @State private var mode = ProofMode.wipe
    @State private var split = 0.5
    @State private var zoom = ProofZoom()
    @State private var pictures = ProofPictures()
    @State private var attempt = 0
    @Environment(\.dismiss) private var dismiss
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    private var comparison: ResultComparison { comparisons[index] }

    var body: some View {
        NavigationStack {
            VStack(spacing: 12) {
                if comparison.missing == nil {
                    Picker("Compare", selection: $mode) {
                        ForEach(ProofMode.allCases) { Text($0.rawValue).tag($0) }
                    }
                    .pickerStyle(.segmented)
                    .padding(.horizontal, 16)
                }
                GeometryReader { canvas($0.size) }
                    .clipped()
                    .padding(.horizontal, 16)
                ScrollView {
                    ProofFacts(comparison: comparison, pictures: pictures, showsChange: true) { attempt += 1 }
                        .padding(.horizontal, 20)
                }
                .scrollBounceBehavior(.basedOnSize)
                .frame(maxHeight: 132)
                .fixedSize(horizontal: false, vertical: true)
            }
            .padding(.vertical, 8)
            .background(ToolrollTheme.paper.ignoresSafeArea())
            .navigationTitle(comparison.title ?? "Before and after")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .topBarTrailing) { Button("Done") { dismiss() } }
                if comparisons.count > 1 {
                    ToolbarItemGroup(placement: .bottomBar) {
                        Button("Previous", systemImage: "chevron.left") { move(-1) }.disabled(index == 0)
                        Spacer()
                        Text("\(index + 1) of \(comparisons.count)").font(.footnote).monospacedDigit()
                            .accessibilityLabel("Comparison \(index + 1) of \(comparisons.count)")
                        Spacer()
                        Button("Next", systemImage: "chevron.right") { move(1) }.disabled(index == comparisons.count - 1)
                    }
                }
            }
        }
        .task(id: "\(index)#\(attempt)") { await pictures.load(comparison, appState: appState, task: task, scope: scope) }
    }

    private func move(_ step: Int) {
        index = min(comparisons.count - 1, max(0, index + step))
        zoom = ProofZoom()
        split = 0.5
    }

    private func canvas(_ size: CGSize) -> some View {
        ZStack {
            if pictures.comparable {
                switch mode {
                case .wipe: wipe(size)
                case .sideBySide: sideBySide(size)
                case .diff: difference(size)
                }
            } else if let side = [ProofSide.after, .before].first(where: { pictures[$0].image != nil }) {
                pane(side, size)
            } else if !pictures.before.isFailed && !pictures.after.isFailed {
                ProgressView()
            }
        }
        .frame(width: size.width, height: size.height)
        .contentShape(Rectangle())
        .gesture(gestures(size))
        .onTapGesture(count: 2) { withAnimation(reduceMotion ? nil : .smooth(duration: 0.3)) { zoom.toggle() } }
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(["Screenshots", comparison.title].compactMap { $0 }.joined(separator: ": "))
        .accessibilityValue(spoken)
        .accessibilityAddTraits(.isImage)
        .accessibilityIdentifier("proof.canvas")
        .accessibilityZoomAction { zoom.step(in: $0.direction == .zoomIn, size: size) }
        .modifier(WipeByVoice(on: mode == .wipe && pictures.comparable, split: $split))
    }

    private var spoken: String {
        guard pictures.comparable else { return pictures.after.image != nil ? "After" : pictures.before.image != nil ? "Before" : "Loading" }
        switch mode {
        case .wipe: return "Wipe, \(Int((split * 100).rounded()))% before"
        case .sideBySide: return "Before and after, side by side"
        case .diff: return "Changes highlighted on after"
        }
    }

    // MARK: The three ways

    private func wipe(_ size: CGSize) -> some View {
        let x = size.width * split
        return ZStack {
            picture(.after, size)
            // Opaque behind the before picture, so a longer after never shows through as if it were before.
            ZStack { ToolrollTheme.paper; picture(.before, size) }
                .mask(alignment: .leading) { Rectangle().frame(width: x) }
            ZStack {
                Rectangle().fill(.white).frame(width: 2).shadow(color: .black.opacity(0.5), radius: 1)
                Image(systemName: "chevron.left.chevron.right").font(.footnote.weight(.semibold)).foregroundStyle(ToolrollTheme.ink)
                    .dynamicTypeSize(...DynamicTypeSize.xLarge)
                    .frame(width: 44, height: 44).modifier(ProofGlass())
            }
            .frame(width: 44)
            .contentShape(Rectangle())
            .highPriorityGesture(DragGesture(minimumDistance: 1, coordinateSpace: .named("proof")).onChanged { slide($0.location.x, size) })
            .position(x: x, y: size.height / 2)
            tags(before: split > 0.15, after: split < 0.85, size)
        }
        .coordinateSpace(.named("proof"))
    }

    private func sideBySide(_ size: CGSize) -> some View {
        let ratio = max(self.ratio(.before), self.ratio(.after))
        let stacked = ProofLayout.stacks(width: size.width, height: size.height, ratio: ratio)
        let each = stacked ? CGSize(width: size.width, height: (size.height - 8) / 2) : CGSize(width: (size.width - 8) / 2, height: size.height)
        let layout = stacked ? AnyLayout(VStackLayout(spacing: 8)) : AnyLayout(HStackLayout(spacing: 8))
        return layout { pane(.before, each); pane(.after, each) }
    }

    private func difference(_ size: CGSize) -> some View {
        ZStack {
            picture(.after, size, heatmap: pictures.difference?.heatmap)
            tags(before: false, after: true, size)
        }
    }

    private func pane(_ side: ProofSide, _ size: CGSize) -> some View {
        ZStack {
            picture(side, size)
            tags(before: side == .before, after: side == .after, size)
        }
        .clipped()
    }

    /// Both pictures at one width in one frame as tall as the taller, so the same place is the same point on either.
    private func picture(_ side: ProofSide, _ size: CGSize, heatmap: CGImage? = nil) -> some View {
        let fitted = fitted(size)
        return ZStack(alignment: .top) {
            if let image = pictures[side].image {
                Image(uiImage: image).resizable().aspectRatio(contentMode: .fit)
                    .overlay { if let heatmap { ProofHighlight(heatmap: heatmap) } }
            }
        }
        .frame(width: fitted.width, height: fitted.height, alignment: .top)
        .scaleEffect(zoom.scale)
        .offset(zoom.offset)
        .frame(width: size.width, height: size.height)
    }

    private func fitted(_ size: CGSize) -> CGSize {
        let tallest = max(ratio(.before), ratio(.after), 0.01), width = min(size.width, size.height / tallest)
        return CGSize(width: width, height: width * tallest)
    }

    /// Before at the left and After at the right, on the picture's own corners. They stay put while it zooms.
    private func tags(before: Bool, after: Bool, _ size: CGSize) -> some View {
        let fitted = fitted(size)
        return HStack(alignment: .bottom) {
            if before { ProofTag(side: .before) }
            Spacer(minLength: 0)
            if after { ProofTag(side: .after) }
        }
        .padding(8)
        .frame(width: fitted.width, height: fitted.height, alignment: .bottom)
        .allowsHitTesting(false)
    }

    private func ratio(_ side: ProofSide) -> Double {
        pictures[side].image.map { $0.size.height / max(1, $0.size.width) } ?? 0
    }

    // MARK: Gestures

    private func gestures(_ size: CGSize) -> some Gesture {
        MagnifyGesture()
            .onChanged { zoom.pinch($0.magnification, in: size) }
            .onEnded { _ in zoom.settle() }
            .simultaneously(with: DragGesture()
                .onChanged { value in
                    if zoom.isZoomed { zoom.drag(value.translation, in: size) } else if mode == .wipe { slide(value.location.x, size) }
                }
                .onEnded { _ in zoom.settle() })
    }

    private func slide(_ x: Double, _ size: CGSize) {
        split = min(1, max(0, x / max(1, size.width)))
    }
}

private struct WipeByVoice: ViewModifier {
    let on: Bool
    @Binding var split: Double

    func body(content: Content) -> some View {
        if on {
            content.accessibilityAdjustableAction { split = min(1, max(0, split + ($0 == .increment ? 0.1 : -0.1))) }
        } else { content }
    }
}

/// The changed places over a dimmed picture.
private struct ProofHighlight: View {
    let heatmap: CGImage

    var body: some View {
        ZStack {
            Color(uiColor: .systemBackground).opacity(0.45)
            Image(uiImage: UIImage(cgImage: heatmap)).resizable()
        }
    }
}

private struct ProofTag: View {
    let side: ProofSide

    var body: some View { Text(side.rawValue).modifier(ProofTagStyle(strong: side == .before)) }
}

private struct ProofTagStyle: ViewModifier {
    /// Before is the exception, so it reads at a glance.
    let strong: Bool

    func body(content: Content) -> some View {
        let shape = RoundedRectangle(cornerRadius: 6, style: .continuous)
        let words = content.font(.caption.weight(.semibold)).dynamicTypeSize(...DynamicTypeSize.accessibility2)
            .padding(.horizontal, 8).padding(.vertical, 4)
        if strong { words.foregroundStyle(ToolrollTheme.onInk).background(ToolrollTheme.ink, in: shape) }
        else { words.foregroundStyle(ToolrollTheme.ink).background(.regularMaterial, in: shape) }
    }
}

private struct ProofSwitch: View {
    let title: String
    @Binding var isOn: Bool
    @Environment(\.toolrollAppearance) private var appearance

    private var tint: Color { appearance.tintText }

    var body: some View {
        Toggle(isOn: $isOn) {
            Text(title).font(.subheadline.weight(.semibold)).foregroundStyle(isOn ? tint : ToolrollTheme.ink).frame(minHeight: 32)
        }
            .toggleStyle(.button)
            .buttonStyle(.bordered)
            .buttonBorderShape(.capsule)
            .fixedSize()
            .frame(minHeight: 44)
    }
}

private struct ProofGlass: ViewModifier {
    @Environment(\.accessibilityReduceTransparency) private var reduceTransparency

    func body(content: Content) -> some View {
        if #available(iOS 26, *), !reduceTransparency { content.glassEffect(.regular.interactive(), in: Circle()) }
        else { content.background(.regularMaterial, in: Circle()) }
    }
}

/// Press and hold that never takes a scroll: the page can move under a held finger, and once the finger travels the hold
/// is over.
private struct ProofHoldSurface: UIViewRepresentable {
    let canHold: Bool
    let onHold: (Bool) -> Void
    let onTap: () -> Void

    func makeCoordinator() -> Coordinator { Coordinator(self) }

    func makeUIView(context: Context) -> UIView {
        let view = UIView()
        view.isAccessibilityElement = false
        let hold = UILongPressGestureRecognizer(target: context.coordinator, action: #selector(Coordinator.held))
        hold.minimumPressDuration = 0.12
        hold.name = "hold"
        hold.delegate = context.coordinator
        view.addGestureRecognizer(hold)
        view.addGestureRecognizer(UITapGestureRecognizer(target: context.coordinator, action: #selector(Coordinator.tapped)))
        return view
    }

    func updateUIView(_ view: UIView, context: Context) {
        context.coordinator.surface = self
        view.gestureRecognizers?.first { $0.name == "hold" }?.isEnabled = canHold
    }

    @MainActor
    final class Coordinator: NSObject, UIGestureRecognizerDelegate {
        var surface: ProofHoldSurface
        private var start = CGPoint.zero

        init(_ surface: ProofHoldSurface) { self.surface = surface }

        @objc func held(_ hold: UILongPressGestureRecognizer) {
            switch hold.state {
            case .began:
                start = hold.location(in: nil)
                surface.onHold(true)
            case .changed:
                let now = hold.location(in: nil)
                if hypot(now.x - start.x, now.y - start.y) > hold.allowableMovement {
                    hold.isEnabled = false
                    hold.isEnabled = true
                }
            case .ended, .cancelled, .failed: surface.onHold(false)
            default: break
            }
        }

        @objc func tapped() { surface.onTap() }

        func gestureRecognizer(_ hold: UIGestureRecognizer, shouldRecognizeSimultaneouslyWith other: UIGestureRecognizer) -> Bool {
            !(other is UITapGestureRecognizer)
        }
    }
}
