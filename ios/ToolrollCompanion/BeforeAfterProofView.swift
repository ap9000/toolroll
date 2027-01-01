import SwiftUI
import ToolrollCompanionCore
import ToolrollSharedUI

/// Screenshots read in this app session, by pairing, result and screenshot: up to 96 MB of them, cleared with the Mac.
/// Read and decoded away from the main thread, no larger than they show.
@MainActor
final class ResultImages {
    static let shared = ResultImages()

    private enum Kept { case data(Data), picture(ProofImage), difference(ProofDifference) }

    private var kept = ByteCache<Kept>(limit: 96 * 1_024 * 1_024)

    static func key(scope: String?, task: String, run: Int, artifact: Int) -> String { "\(scope ?? "-")\u{0}\(task)#\(run)#\(artifact)" }

    func picture(_ key: String, _ detail: ProofDetail) -> ProofImage? {
        if case .picture(let found) = kept.value("\(key)#\(detail.rawValue)") { found } else { nil }
    }

    func load(_ shot: ResultScreenshot, _ detail: ProofDetail, run: Int, appState: CompanionAppState, task: String, scope: String?) async throws -> ProofImage {
        let key = Self.key(scope: scope, task: task, run: run, artifact: shot.artifact)
        if let found = picture(key, detail) { return found }
        let bytesKey = detail != .full ? key + "#preview" : key
        let data: Data
        if case .data(let found) = kept.value(bytesKey) { data = found } else {
            data = try await appState.resultImage(task: task, run: run, artifact: shot.artifact, scope: scope, thumbnail: detail != .full)
            try Task.checkCancellation()
            kept.keep(.data(data), for: bytesKey, bytes: data.count)
        }
        guard let decoded = try await Self.aside({ ProofImage.decode(data, detail) }) else { throw ResultImageError.malformed }
        kept.keep(.picture(decoded), for: "\(key)#\(detail.rawValue)", bytes: decoded.bytes)
        return decoded
    }

    /// What changed between two pictures, worked out once. `pair` names them.
    func difference(_ pair: String, before: ProofImage, after: ProofImage) async throws -> ProofDifference {
        if case .difference(let found) = kept.value(pair) { return found }
        let found = try await Self.aside { try ProofDifference.compare(before: before.image, after: after.image) }
        kept.keep(.difference(found), for: pair, bytes: found.bytes)
        return found
    }

    func clear() { kept.removeAll() }

    /// Off the main thread, and stopped when whoever asked goes away.
    private static func aside<Found: Sendable>(_ work: @escaping @Sendable () throws -> Found) async throws -> Found {
        let task = Task.detached(priority: .userInitiated, operation: work)
        let found = try await withTaskCancellationHandler { try await task.value } onCancel: { task.cancel() }
        try Task.checkCancellation()
        return found
    }
}

/// Both pictures of one comparison and what changed between them, read through the same cache as every screenshot.
@MainActor
@Observable
final class ProofPictures {
    enum Picture {
        case none, loading, failed, ready(ProofImage)

        var ready: ProofImage? { if case .ready(let image) = self { image } else { nil } }
        var isFailed: Bool { if case .failed = self { true } else { false } }
    }

    private(set) var before = Picture.none
    private(set) var after = Picture.none
    private(set) var difference: ProofDifference?
    private var shown: ResultComparison?

    subscript(side: ProofSide) -> Picture { side == .before ? before : after }
    var comparable: Bool { before.ready != nil && after.ready != nil }

    /// Reads whatever isn't here yet, so trying again leaves a picture that did load alone.
    func load(_ comparison: ResultComparison, detail: ProofDetail = .page, appState: CompanionAppState, task: String, scope: String?) async {
        if shown != comparison {
            shown = comparison
            (before, after, difference) = (.none, .none, nil)
        }
        async let first: Void = read(.before, detail, appState: appState, task: task, scope: scope)
        async let second: Void = read(.after, detail, appState: appState, task: task, scope: scope)
        _ = await (first, second)
        guard difference == nil, shown == comparison, let left = comparison.before, let right = comparison.after,
              let old = before.ready, let new = after.ready else { return }
        let pair = [left, right].map { ResultImages.key(scope: scope, task: task, run: $0.run, artifact: $0.shot.artifact) }.joined(separator: "|")
        guard let found = try? await ResultImages.shared.difference(pair, before: old, after: new), shown == comparison else { return }
        difference = found
    }

    private func read(_ side: ProofSide, _ detail: ProofDetail, appState: CompanionAppState, task: String, scope: String?) async {
        guard let comparison = shown, let from = comparison[side], self[side].ready == nil else { return }
        set(side, .loading)
        do {
            let image = try await ResultImages.shared.load(from.shot, detail, run: from.run, appState: appState, task: task, scope: scope)
            if shown == comparison, !Task.isCancelled { set(side, .ready(image)) }
        } catch {
            if shown == comparison, !Task.isCancelled { set(side, .failed) }
        }
    }

    private func set(_ side: ProofSide, _ picture: Picture) {
        if side == .before { before = picture } else { after = picture }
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
            VStack(alignment: .leading, spacing: 12) {
                SectionLabel("Before and after")
                if let title = comparison.title {
                    Text(verbatim: title).font(.subheadline.weight(.medium)).foregroundStyle(ToolrollTheme.ink)
                }
                VStack(alignment: .leading, spacing: 8) {
                    picture(comparison)
                    // Under the picture, never on it: the change may be in any corner.
                    caption(comparison)
                }
                controls
                ProofFacts(comparison: comparison, failed: [ProofSide.before, .after].first { $0 != side && pictures[$0].isFailed }) { attempt += 1 }
            }
            .frame(maxWidth: 560, alignment: .leading)
            .onChange(of: appState.pictureReachable) {
                if pictures.before.isFailed || pictures.after.isFailed { attempt += 1 }
            }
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
        return comparisons.first?.after == nil ? .before : .after
    }

    private func picture(_ comparison: ResultComparison) -> some View {
        let ratio = (pictures.after.ready ?? pictures.before.ready)?.ratio ?? Self.tallest
        let shape = RoundedRectangle(cornerRadius: DesignTokens.radiusCard, style: .continuous)
        return Color.clear
            .aspectRatio(1 / Self.tallest, contentMode: .fit)
            .overlay(alignment: .top) {
                GeometryReader { window in
                    let down = ProofLayout.scroll(picture: window.size.width * ratio, window: window.size.height, rows: pictures.difference?.rows)
                    ZStack(alignment: .top) {
                        // Both stay drawn, so the swap has nothing to wait for.
                        ForEach([ProofSide.before, .after], id: \.self) { one in
                            if let image = pictures[one].ready {
                                Image(decorative: image.image, scale: 1).resizable()
                                    .frame(width: window.size.width, height: window.size.width * image.ratio)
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
            .clipShape(shape)
            .overlay(shape.strokeBorder(ToolrollTheme.border, lineWidth: 0.5))
            .animation(reduceMotion ? nil : .smooth(duration: 0.16), value: pictures[side].ready != nil)
            .accessibilityHidden(true)
            .overlay {
                if pictures[side].ready == nil {
                    ProofUnloaded(side: side, failed: pictures[side].isFailed) { attempt += 1 }
                } else {
                    // Spoken for by the surface, whose frame is the picture as cropped.
                    ProofHoldSurface(canHold: pictures.comparable, onHold: { holding = $0 }, onTap: { inspecting = true })
                        .accessibilityElement(children: .ignore)
                        .accessibilityLabel(["Screenshot", comparison.title].compactMap { $0 }.joined(separator: ": "))
                        .accessibilityValue(comparison.spoken(side))
                        .accessibilityHint("Opens it full screen")
                        .accessibilityAddTraits([.isImage, .isButton])
                        .accessibilityIdentifier("proof.picture")
                        .accessibilityAction { inspecting = true }
                        .accessibilityActions {
                            if pictures.comparable { Button(showsBefore ? "Show after" : "Show before") { show(before: !showsBefore) } }
                        }
                }
            }
    }

    private func caption(_ comparison: ResultComparison) -> some View {
        VStack(alignment: .leading, spacing: 4) {
            ViewThatFits(in: .horizontal) {
                HStack(spacing: 8) { ProofTag(side: side, build: comparison.build(side)); Spacer(minLength: 0); holdCue }
                VStack(alignment: .leading, spacing: 4) { ProofTag(side: side, build: comparison.build(side)); holdCue }
            }
            .accessibilityHidden(true)
            if pictures.comparable {
                // Its line is there from the start, so nothing moves beneath a finger when it's known.
                Text(pictures.difference?.summary ?? "Comparing…").monospacedDigit()
            }
        }
        .font(.footnote)
        .foregroundStyle(ToolrollTheme.muted)
    }

    @ViewBuilder private var holdCue: some View {
        if pictures.comparable { Text("Hold for Before").opacity(side == .after ? 1 : 0) }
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
        HStack(spacing: 8) {
            if comparisons.count > 1 {
                Text("1 of \(comparisons.count)").font(.footnote).monospacedDigit().foregroundStyle(ToolrollTheme.muted).fixedSize()
                    .accessibilityLabel("Comparison 1 of \(comparisons.count)")
            }
            Button("Inspect") { inspecting = true }
                .buttonStyle(ThemeButtonStyle(.secondary, expand: false))
                .accessibilityHint(comparisons.count > 1 ? "Opens \(comparisons.count) comparisons full screen" : "Opens it full screen")
        }
    }

    private func show(before: Bool) {
        showsBefore = before
        AccessibilityNotification.Announcement("Showing \(before ? "before" : "after")").post()
    }
}

private extension ResultComparison {
    /// "After, build #5".
    func spoken(_ side: ProofSide) -> String {
        [side.rawValue, build(side).map { $0.prefix(1).lowercased() + $0.dropFirst() }].compactMap { $0 }.joined(separator: ", ")
    }
}

/// What the check says about the two pictures, how much changed, and anything missing. Shared by the page and the
/// full screen.
private struct ProofFacts: View {
    let comparison: ResultComparison
    var change: String?
    /// A picture that couldn't be read and isn't the one on screen, which says so itself.
    var failed: ProofSide?
    var retry: () -> Void = {}

    var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            if let words = comparison.words {
                Label { Text(verbatim: words).foregroundStyle(ToolrollTheme.ink) } icon: { standing }
                    .fixedSize(horizontal: false, vertical: true)
            }
            if let missing = comparison.missing { Text(missing) }
            if let change { Text(change).monospacedDigit() }
            if let failed {
                Button(action: retry) {
                    Label("Couldn't load the \(failed.rawValue.lowercased()) screenshot. Try again", systemImage: "arrow.clockwise").frame(minHeight: 44)
                }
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
}

/// Where a picture goes while it loads, and when it can't.
private struct ProofUnloaded: View {
    let side: ProofSide
    let failed: Bool
    let retry: () -> Void

    var body: some View {
        let name = side.rawValue.lowercased()
        if failed {
            VStack(spacing: 4) {
                Image(systemName: "photo").font(.title2).foregroundStyle(ToolrollTheme.muted).accessibilityHidden(true)
                Text("Couldn't load the \(name) screenshot").font(.footnote).foregroundStyle(ToolrollTheme.muted).multilineTextAlignment(.center)
                Button(action: retry) { Text("Try again").font(.subheadline.weight(.semibold)).frame(minWidth: 44, minHeight: 44).contentShape(Rectangle()) }
                    .buttonStyle(.plain).foregroundStyle(ToolrollTheme.ink)
                    .accessibilityLabel("Try again to load the \(name) screenshot")
            }
            .padding(12)
        } else {
            ZStack {
                Rectangle()
                    .fill(ToolrollTheme.raised)
                    .toolrollShimmer()
                Image(systemName: "photo")
                    .font(.title2)
                    .foregroundStyle(ToolrollTheme.subtle.opacity(0.5))
                    .accessibilityHidden(true)
            }
            .accessibilityElement()
            .accessibilityLabel("Loading the \(name) screenshot")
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
    @State private var wiped = ProofWipe()
    @State private var zoom = ProofZoom()
    @State private var pictures = ProofPictures()
    @State private var attempt = 0
    @ScaledMetric(relativeTo: .footnote) private var scaledCaption = 32
    @Environment(\.dynamicTypeSize) private var textSize
    @Environment(\.dismiss) private var dismiss
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    private var comparison: ResultComparison { comparisons[index] }
    /// The line naming a side. Two share a phone's width, so it grows less than the words under it.
    private var captionHeight: Double { min(scaledCaption, 40) }

    var body: some View {
        NavigationStack {
            VStack(spacing: 12) {
                if comparison.missing == nil {
                    Picker("Compare", selection: $mode) {
                        ForEach(ProofMode.allCases) { Text($0.rawValue).tag($0) }
                    }
                    .pickerStyle(.segmented)
                    .padding(.horizontal, 16)
                    .disabled(!pictures.comparable)
                }
                GeometryReader { canvas($0.size) }
                    .padding(.horizontal, 16)
                ScrollView {
                    ProofFacts(comparison: comparison, change: pictures.difference?.summary)
                        .padding(.horizontal, 16)
                }
                .scrollBounceBehavior(.basedOnSize)
                .frame(maxHeight: textSize.isAccessibilitySize ? 200 : 132)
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
                        Text("\(index + 1) of \(comparisons.count)").font(.footnote).monospacedDigit().fixedSize()
                            .accessibilityLabel("Comparison \(index + 1) of \(comparisons.count)")
                        Spacer()
                        Button("Next", systemImage: "chevron.right") { move(1) }.disabled(index == comparisons.count - 1)
                    }
                }
            }
        }
        .onChange(of: appState.pictureReachable) {
            if pictures.before.isFailed || pictures.after.isFailed { attempt += 1 }
        }
        .task(id: "\(index)#\(attempt)") {
            await pictures.load(comparison, detail: .full, appState: appState, task: task, scope: scope)
        }
    }

    private func move(_ step: Int) {
        index = min(comparisons.count - 1, max(0, index + step))
        zoom = ProofZoom()
        wiped = ProofWipe()
    }

    /// The sides shown each in their own space: both side by side, or while one of them isn't there to compare.
    private var panes: [ProofSide] {
        pictures.comparable && mode != .sideBySide ? [] : [ProofSide.before, .after].filter { comparison[$0] != nil }
    }

    @ViewBuilder
    private func canvas(_ size: CGSize) -> some View {
        let content = Group {
            if !panes.isEmpty { split(size) } else if mode == .wipe { wipe(room(size)) } else { difference(room(size)) }
        }
        .frame(width: size.width, height: size.height)
        .contentShape(Rectangle())
        .gesture(gestures(size))
        .onTapGesture(count: 2) { point in
            withAnimation(reduceMotion ? nil : .smooth(duration: 0.3)) { zoom.toggle(at: middle(point, size), in: room(size)) }
        }
        if pictures.comparable {
            content
                .accessibilityElement(children: .ignore)
                .accessibilityLabel(["Screenshots", comparison.title].compactMap { $0 }.joined(separator: ": "))
                .accessibilityValue(spoken)
                .accessibilityAddTraits(.isImage)
                .accessibilityIdentifier("proof.canvas")
                .accessibilityZoomAction { zoom.step(by: $0.direction == .zoomIn ? 1.5 : 1 / 1.5, at: change(room(size)), in: room(size)) }
                .modifier(WipeByVoice(on: mode == .wipe, wipe: $wiped))
        } else {
            content.accessibilityElement(children: .contain)
        }
    }

    private var spoken: String {
        let sides = "\(comparison.spoken(.before)). \(comparison.spoken(.after))."
        switch mode {
        case .wipe: return "Wipe, \(Int((wiped.split * 100).rounded()))% before. \(sides)"
        case .sideBySide: return "Side by side. \(sides)"
        case .diff: return "Changes highlighted on after. \(sides)"
        }
    }

    // MARK: Places

    private func stacked(_ size: CGSize) -> Bool {
        panes.count == 2 && ProofLayout.stacks(width: size.width, height: size.height, ratio: max(ratio(.before), ratio(.after)))
    }

    /// The space one picture has: the canvas or half of it, less the line under it that names its side.
    private func room(_ size: CGSize) -> CGSize {
        let two = panes.count == 2, over = stacked(size)
        return CGSize(width: two && !over ? (size.width - 12) / 2 : size.width,
                      height: max(1, (two && over ? (size.height - 12) / 2 : size.height) - captionHeight))
    }

    /// A point on the canvas, from the middle of the picture it is on.
    private func middle(_ point: CGPoint, _ size: CGSize) -> CGPoint {
        let room = room(size), over = stacked(size), two = panes.count == 2
        let x = two && !over && point.x > size.width / 2 ? point.x - room.width - 12 : point.x
        let y = two && over && point.y > size.height / 2 ? point.y - room.height - captionHeight - 12 : point.y
        return CGPoint(x: x - room.width / 2, y: y - room.height / 2)
    }

    /// The middle of what changed, for a zoom that has no fingers to follow.
    private func change(_ room: CGSize) -> CGPoint {
        guard let area = pictures.difference?.area else { return .zero }
        let fitted = fitted(room)
        return CGPoint(x: (area.midX - 0.5) * fitted.width, y: area.midY * fitted.width * ratio(.after) - fitted.height / 2)
    }

    // MARK: The three ways

    private func wipe(_ room: CGSize) -> some View {
        let x = room.width * wiped.split
        return VStack(spacing: 0) {
            ZStack {
                picture(.after, room)
                // Opaque behind the before picture, so a longer after never shows through as if it were before.
                ZStack { ToolrollTheme.paper; picture(.before, room) }
                    .mask(alignment: .leading) { Rectangle().frame(width: x) }
                ZStack {
                    // A line with an edge of the other shade, to be seen on any picture.
                    Rectangle().fill(ToolrollTheme.paper).frame(width: 4)
                    Rectangle().fill(ToolrollTheme.ink).frame(width: 2)
                    Image(systemName: "chevron.left.chevron.right").font(.footnote.weight(.semibold)).foregroundStyle(ToolrollTheme.ink)
                        .dynamicTypeSize(...DynamicTypeSize.xLarge)
                        .frame(width: 44, height: 44).modifier(ProofGlass())
                }
                .frame(width: 44)
                .contentShape(Rectangle())
                .highPriorityGesture(DragGesture(minimumDistance: 1, coordinateSpace: .named("proof"))
                    .onChanged { wiped.slide(to: $0.location.x / max(1, room.width)) }
                    .onEnded { _ in wiped.slideEnded() })
                .position(x: x, y: room.height / 2)
            }
            .frame(width: room.width, height: room.height)
            .clipped()
            .coordinateSpace(.named("proof"))
            HStack(spacing: 8) { tag(.before); Spacer(minLength: 0); tag(.after) }.frame(height: captionHeight)
        }
    }

    private func difference(_ room: CGSize) -> some View {
        VStack(alignment: .leading, spacing: 0) {
            picture(.after, room, heatmap: pictures.difference?.heatmap).clipped()
            tag(.after).frame(height: captionHeight)
        }
    }

    private func split(_ size: CGSize) -> some View {
        let room = room(size)
        let layout = stacked(size) ? AnyLayout(VStackLayout(spacing: 12)) : AnyLayout(HStackLayout(spacing: 12))
        return layout {
            ForEach(panes, id: \.self) { side in
                VStack(alignment: .leading, spacing: 0) {
                    if pictures[side].ready != nil {
                        picture(side, room).clipped()
                            .accessibilityElement()
                            .accessibilityLabel(["Screenshot", comparison.title].compactMap { $0 }.joined(separator: ": "))
                            .accessibilityValue(comparison.spoken(side))
                            .accessibilityAddTraits(.isImage)
                    } else {
                        ProofUnloaded(side: side, failed: pictures[side].isFailed) { attempt += 1 }
                            .frame(width: room.width, height: room.height)
                            .background(ToolrollTheme.raised, in: RoundedRectangle(cornerRadius: DesignTokens.radiusCard, style: .continuous))
                    }
                    tag(side).frame(height: captionHeight).accessibilityHidden(true)
                }
            }
        }
    }

    private func tag(_ side: ProofSide) -> some View {
        ProofTag(side: side, build: comparison.build(side)).font(.footnote).foregroundStyle(ToolrollTheme.muted).lineLimit(1).minimumScaleFactor(0.5)
            .dynamicTypeSize(...DynamicTypeSize.xxxLarge)
    }

    /// Both pictures at one width in one frame as tall as the taller, so the same place is the same point on either.
    private func picture(_ side: ProofSide, _ room: CGSize, heatmap: CGImage? = nil) -> some View {
        let fitted = fitted(room)
        return ZStack(alignment: .top) {
            if let image = pictures[side].ready {
                Image(decorative: image.image, scale: 1).resizable().aspectRatio(contentMode: .fit)
                    .overlay { if let heatmap { ProofHighlight(heatmap: heatmap) } }
            }
        }
        .frame(width: fitted.width, height: fitted.height, alignment: .top)
        .scaleEffect(zoom.scale)
        .offset(zoom.offset)
        .frame(width: room.width, height: room.height)
    }

    private func fitted(_ room: CGSize) -> CGSize {
        let tallest = max(ratio(.before), ratio(.after), 0.01), width = min(room.width, room.height / tallest)
        return CGSize(width: width, height: width * tallest)
    }

    private func ratio(_ side: ProofSide) -> Double { pictures[side].ready?.ratio ?? 0 }

    // MARK: Gestures

    private func gestures(_ size: CGSize) -> some Gesture {
        MagnifyGesture()
            .onChanged {
                wiped.pinch()
                zoom.pinch($0.magnification, at: middle($0.startLocation, size), in: room(size))
            }
            .onEnded { _ in
                wiped.pinchEnded()
                zoom.pinchEnded()
            }
            .simultaneously(with: DragGesture()
                .onChanged { value in
                    if !zoom.isZoomed, mode == .wipe { wiped.slide(to: value.location.x / max(1, size.width)) }
                    zoom.drag(value.translation, in: room(size))
                }
                .onEnded { _ in
                    wiped.slideEnded()
                    zoom.dragEnded()
                })
    }
}

private struct WipeByVoice: ViewModifier {
    let on: Bool
    @Binding var wipe: ProofWipe

    func body(content: Content) -> some View {
        if on {
            content.accessibilityAdjustableAction { wipe.step(by: $0 == .increment ? 0.1 : -0.1) }
        } else { content }
    }
}

/// The changed places over a dimmed picture.
private struct ProofHighlight: View {
    let heatmap: CGImage

    var body: some View {
        ZStack {
            ToolrollTheme.content.opacity(0.45)
            Image(decorative: heatmap, scale: 1).resizable()
        }
    }
}

/// A side and the build it's from. Before is the exception, so it reads at a glance.
private struct ProofTag: View {
    let side: ProofSide
    let build: String?

    var body: some View {
        HStack(spacing: 8) {
            Text(side.rawValue).fontWeight(.semibold)
                .foregroundStyle(side == .before ? ToolrollTheme.onInk : ToolrollTheme.ink)
                .padding(.horizontal, side == .before ? 8 : 0).padding(.vertical, 4)
                .background(side == .before ? ToolrollTheme.ink : .clear, in: RoundedRectangle(cornerRadius: DesignTokens.radiusSm, style: .continuous))
            if let build { Text(verbatim: build).monospacedDigit() }
        }
    }
}

private struct ProofSwitch: View {
    let title: String
    @Binding var isOn: Bool
    @Environment(\.toolrollAppearance) private var appearance

    private var tint: Color { appearance.tintText }

    var body: some View {
        Toggle(isOn: $isOn) {
            Text(title).font(.subheadline.weight(.semibold)).foregroundStyle(isOn ? tint : ToolrollTheme.ink)
                .lineLimit(nil).multilineTextAlignment(.center)
                .fixedSize(horizontal: false, vertical: true)
                .frame(minHeight: 32)
        }
            .toggleStyle(.button)
            .buttonStyle(.bordered)
            .buttonBorderShape(.roundedRectangle(radius: DesignTokens.Radius.small))
            .frame(minHeight: DesignTokens.targetTouch)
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
/// is over. A quick tap opens it: the hold starts only after a tap would have ended, and not under a finger that has
/// begun to drag.
private struct ProofHoldSurface: UIViewRepresentable {
    let canHold: Bool
    let onHold: (Bool) -> Void
    let onTap: () -> Void

    func makeCoordinator() -> Coordinator { Coordinator(self) }

    func makeUIView(context: Context) -> UIView {
        let view = UIView()
        view.isAccessibilityElement = false
        let hold = UILongPressGestureRecognizer(target: context.coordinator, action: #selector(Coordinator.held))
        hold.minimumPressDuration = 0.25
        hold.allowableMovement = 6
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
