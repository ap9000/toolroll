import AppKit
import SwiftUI
import ToolrollCore

public enum BeforeAfterCompareMode: String, CaseIterable, Identifiable, Sendable {
    case sideBySide = "Side-by-Side"
    case wipe = "Wipe"
    case diff = "Diff"

    public var id: String { rawValue }
}

public struct BeforeAfterProofView: View {
    public let title: String
    public let beforeImage: NSImage
    public let afterImage: NSImage
    public let beforeLabel: String
    public let afterLabel: String
    public let compact: Bool
    public let onOpenCanvas: (() -> Void)?
    public let onPinNote: (() -> Void)?

    @State private var mode: BeforeAfterCompareMode = .sideBySide
    @State private var wipeSplit: CGFloat = 0.5
    @State private var visualDiff: VisualDiffResult? = nil
    @State private var isLightboxOpen: Bool = false

    public init(
        title: String,
        beforeImage: NSImage,
        afterImage: NSImage,
        beforeLabel: String = "Before",
        afterLabel: String = "After",
        compact: Bool = false,
        onOpenCanvas: (() -> Void)? = nil,
        onPinNote: (() -> Void)? = nil
    ) {
        self.title = title
        self.beforeImage = beforeImage
        self.afterImage = afterImage
        self.beforeLabel = beforeLabel
        self.afterLabel = afterLabel
        self.compact = compact
        self.onOpenCanvas = onOpenCanvas
        self.onPinNote = onPinNote
    }

    private var previewHeight: CGFloat {
        compact ? 156 : 228
    }

    private var changeSummary: String? {
        guard let visualDiff else { return nil }
        if visualDiff.isIdentical {
            return "Identical"
        }
        return String(format: "%.1f%% changed", visualDiff.changedPercent)
    }

    public var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            headerBar

            Group {
                switch mode {
                case .sideBySide:
                    sideBySideCanvas
                case .wipe:
                    wipeCanvas
                case .diff:
                    diffCanvas
                }
            }
            .frame(maxWidth: .infinity)
            .frame(height: previewHeight)
            .background(ToolrollPalette.ground, in: RoundedRectangle(cornerRadius: 8, style: .continuous))
            .overlay(
                RoundedRectangle(cornerRadius: 8, style: .continuous)
                    .strokeBorder(ToolrollPalette.line, lineWidth: 1)
            )
            .clipShape(RoundedRectangle(cornerRadius: 8, style: .continuous))
        }
        .task(id: diffCacheKey) {
            await computeDiff()
        }
        .sheet(isPresented: $isLightboxOpen) {
            BeforeAfterProofLightbox(
                title: title,
                beforeImage: beforeImage,
                afterImage: afterImage,
                beforeLabel: beforeLabel,
                afterLabel: afterLabel,
                initialMode: mode,
                visualDiff: visualDiff,
                onOpenCanvas: onOpenCanvas
            )
            .dismissSheetOnOutsideClick()
        }
    }

    private var diffCacheKey: String {
        let bw = Int(beforeImage.size.width)
        let bh = Int(beforeImage.size.height)
        let aw = Int(afterImage.size.width)
        let ah = Int(afterImage.size.height)
        return "\(title)-\(bw)x\(bh)-\(aw)x\(ah)"
    }

    private var headerBar: some View {
        VStack(alignment: .leading, spacing: 6) {
            HStack(spacing: 8) {
                Text(title)
                    .font(.system(size: compact ? 11.5 : 12, weight: .semibold))
                    .foregroundStyle(ToolrollPalette.ink)
                    .lineLimit(1)
                    .truncationMode(.middle)

                if let summary = changeSummary {
                    Text(summary).font(.callout).foregroundStyle(.secondary)
                }

                Spacer(minLength: 4)

                if let onOpenCanvas {
                    Button {
                        onOpenCanvas()
                    } label: {
                        HStack(spacing: 3) {
                            Text("Open in Canvas")
                            Image(systemName: "arrow.up.right")
                                .font(.system(size: 9, weight: .semibold))
                        }
                        .font(.system(size: 11, weight: .medium))
                        .foregroundStyle(ToolrollPalette.muted)
                        .padding(.horizontal, 7)
                        .padding(.vertical, 3)
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .toolrollHoverSurface(cornerRadius: 6, isSelected: false)
                }

                if let onPinNote {
                    Button {
                        onPinNote()
                    } label: {
                        HStack(spacing: 3) {
                            Image(systemName: "mappin")
                                .font(.system(size: 9.5, weight: .semibold))
                            Text("Pin note")
                        }
                        .font(.system(size: 11, weight: .medium))
                        .foregroundStyle(ToolrollPalette.muted)
                        .padding(.horizontal, 7)
                        .padding(.vertical, 3)
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .toolrollHoverSurface(cornerRadius: 6, isSelected: false)
                }
            }

            HStack {
                Picker("Comparison", selection: $mode) {
                    ForEach(BeforeAfterCompareMode.allCases) { item in
                        Text(item.rawValue).tag(item)
                    }
                }
                .labelsHidden()
                .pickerStyle(.segmented)
                .fixedSize()

                Spacer()

                Button("Zoom", systemImage: "arrow.up.left.and.arrow.down.right") {
                    isLightboxOpen = true
                }
                .fixedSize()
            }
        }
    }

    private var sideBySideCanvas: some View {
        HStack(spacing: 1) {
            sideFrame(image: beforeImage, label: beforeLabel)
            Rectangle()
                .fill(ToolrollPalette.line)
                .frame(width: 1)
            sideFrame(image: afterImage, label: afterLabel)
        }
        .contentShape(Rectangle())
        .onTapGesture {
            isLightboxOpen = true
        }
    }

    private func sideFrame(image: NSImage, label: String) -> some View {
        ZStack(alignment: .bottomLeading) {
            Image(nsImage: image)
                .resizable()
                .aspectRatio(contentMode: .fit)
                .frame(maxWidth: .infinity, maxHeight: .infinity)
                .padding(6)

            cornerTag(label)
                .padding(8)
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .background(ToolrollPalette.ground)
    }

    private var wipeCanvas: some View {
        GeometryReader { geo in
            let clamped = min(max(wipeSplit, 0.04), 0.96)
            let splitX = geo.size.width * clamped

            ZStack {
                Image(nsImage: afterImage)
                    .resizable()
                    .aspectRatio(contentMode: .fit)
                    .frame(width: geo.size.width, height: geo.size.height)

                Image(nsImage: beforeImage)
                    .resizable()
                    .aspectRatio(contentMode: .fit)
                    .frame(width: geo.size.width, height: geo.size.height)
                    .mask(
                        HStack(spacing: 0) {
                            Rectangle().frame(width: splitX)
                            Spacer(minLength: 0)
                        }
                    )

                Rectangle()
                    .fill(ToolrollPalette.tint)
                    .frame(width: 2)
                    .position(x: splitX, y: geo.size.height / 2)

                ZStack {
                    Circle()
                        .fill(ToolrollPalette.tint)
                        .frame(width: 24, height: 24)
                    Image(systemName: "chevron.left.chevron.right")
                        .font(.system(size: 9.5, weight: .bold))
                        .foregroundStyle(ToolrollPalette.onTint)
                }
                .position(x: splitX, y: geo.size.height / 2)
                .shadow(color: Color.black.opacity(0.25), radius: 4, y: 1)

                VStack {
                    Spacer()
                    HStack {
                        cornerTag(beforeLabel)
                        Spacer()
                        cornerTag(afterLabel)
                    }
                    .padding(8)
                }
            }
            .contentShape(Rectangle())
            .gesture(
                DragGesture(minimumDistance: 0)
                    .onChanged { value in
                        guard geo.size.width > 0 else { return }
                        wipeSplit = min(max(value.location.x / geo.size.width, 0.04), 0.96)
                    }
            )
            .onTapGesture(count: 2) {
                isLightboxOpen = true
            }
        }
    }

    private var diffCanvas: some View {
        ZStack(alignment: .bottomLeading) {
            Image(nsImage: afterImage)
                .resizable()
                .aspectRatio(contentMode: .fit)
                .opacity(0.65)
                .frame(maxWidth: .infinity, maxHeight: .infinity)
                .padding(6)

            if let heat = visualDiff?.heatmapImage {
                let heatNS = NSImage(cgImage: heat, size: NSSize(width: heat.width, height: heat.height))
                Image(nsImage: heatNS)
                    .resizable()
                    .aspectRatio(contentMode: .fit)
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
                    .padding(6)
            }

            cornerTag("Pixel diff")
                .padding(8)
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .contentShape(Rectangle())
        .onTapGesture {
            isLightboxOpen = true
        }
    }

    private func cornerTag(_ text: String) -> some View {
        Text(text)
            .font(.system(size: 10, weight: .semibold))
            .foregroundStyle(ToolrollPalette.ink)
            .padding(.horizontal, 7)
            .padding(.vertical, 3)
            .background(ToolrollPalette.paper, in: RoundedRectangle(cornerRadius: 4))
    }

    private func computeDiff() async {
        guard let bCG = beforeImage.cgImage(forProposedRect: nil, context: nil, hints: nil),
              let aCG = afterImage.cgImage(forProposedRect: nil, context: nil, hints: nil)
        else {
            visualDiff = nil
            return
        }
        let result = await Task.detached(priority: .userInitiated) {
            CanvasVisualDiff.compare(before: bCG, after: aCG, maxWidth: 640)
        }.value
        guard !Task.isCancelled else { return }
        visualDiff = result
    }
}

public struct BeforeAfterProofLightbox: View {
    public let title: String
    public let beforeImage: NSImage
    public let afterImage: NSImage
    public let beforeLabel: String
    public let afterLabel: String
    public let initialMode: BeforeAfterCompareMode
    public let visualDiff: VisualDiffResult?
    public let onOpenCanvas: (() -> Void)?

    @Environment(\.dismiss) private var dismiss
    @State private var showingBefore: Bool = false
    @State private var mode: BeforeAfterCompareMode
    @State private var wipeSplit: CGFloat = 0.5
    @State private var zoomScale: CGFloat = 1.0
    @State private var panOffset: CGSize = .zero
    @State private var dragStartOffset: CGSize = .zero

    public init(
        title: String,
        beforeImage: NSImage,
        afterImage: NSImage,
        beforeLabel: String = "Before",
        afterLabel: String = "After",
        initialMode: BeforeAfterCompareMode = .sideBySide,
        visualDiff: VisualDiffResult? = nil,
        onOpenCanvas: (() -> Void)? = nil
    ) {
        self.title = title
        self.beforeImage = beforeImage
        self.afterImage = afterImage
        self.beforeLabel = beforeLabel
        self.afterLabel = afterLabel
        self.initialMode = initialMode
        self.visualDiff = visualDiff
        self.onOpenCanvas = onOpenCanvas
        _mode = State(initialValue: initialMode)
    }

    public var body: some View {
        VStack(spacing: 0) {
            lightboxHeader
            HairlineDivider()
            lightboxCanvas
            HairlineDivider()
            lightboxFooter
        }
        .frame(minWidth: 820, idealWidth: 980, minHeight: 560, idealHeight: 680)
        .background(ToolrollPalette.ground)
    }

    private var lightboxHeader: some View {
        HStack(spacing: 10) {
            Text(title)
                .font(.system(size: 13, weight: .semibold))
                .foregroundStyle(ToolrollPalette.ink)
                .lineLimit(1)

            if let visualDiff {
                Text(visualDiff.isIdentical ? "Identical" : String(format: "%.1f%% changed", visualDiff.changedPercent))
                    .font(.callout)
                    .foregroundStyle(.secondary)
            }

            Spacer()

            ControlGroup {
                Button(beforeLabel) { showingBefore = true }
                    .fontWeight(showingBefore ? .bold : .regular)
                    .accessibilityAddTraits(showingBefore ? .isSelected : [])
                    .keyboardShortcut(.leftArrow, modifiers: [])
                Button(afterLabel) { showingBefore = false }
                    .fontWeight(!showingBefore ? .bold : .regular)
                    .accessibilityAddTraits(!showingBefore ? .isSelected : [])
                    .keyboardShortcut(.rightArrow, modifiers: [])
            }
            .fixedSize()

            HStack(spacing: 4) {
                Button {
                    zoomScale = max(1.0, zoomScale - 0.5)
                    if zoomScale <= 1.01 { panOffset = .zero; dragStartOffset = .zero }
                } label: {
                    Image(systemName: "minus")
                        .font(.system(size: 10.5, weight: .semibold))
                }
                .buttonStyle(ToolrollIconButtonStyle(size: 24))
                .disabled(zoomScale <= 1.0)

                Text("\(Int((zoomScale * 100).rounded()))%")
                    .font(.callout)
                    .foregroundStyle(ToolrollPalette.muted)
                    .frame(width: 40)

                Button {
                    zoomScale = min(4.0, zoomScale + 0.5)
                } label: {
                    Image(systemName: "plus")
                        .font(.system(size: 10.5, weight: .semibold))
                }
                .buttonStyle(ToolrollIconButtonStyle(size: 24))
                .disabled(zoomScale >= 4.0)

                if zoomScale > 1.0 || panOffset != .zero {
                    Button("Reset") {
                        zoomScale = 1.0
                        panOffset = .zero
                        dragStartOffset = .zero
                    }
                    .buttonStyle(KitButtonStyle(.ghost, compact: true))
                }
            }

            if let onOpenCanvas {
                Button {
                    dismiss()
                    onOpenCanvas()
                } label: {
                    HStack(spacing: 3) {
                        Text("Open in Canvas")
                        Image(systemName: "arrow.up.right")
                            .font(.system(size: 9.5, weight: .semibold))
                    }
                }
                .buttonStyle(KitButtonStyle(.ghost, compact: true))
            }

            Button("Close") { dismiss() }
                .buttonStyle(KitButtonStyle(.ghost, compact: true))
                .keyboardShortcut(.escape, modifiers: [])
        }
        .padding(.horizontal, 16)
        .padding(.vertical, 10)
        .background(ToolrollPalette.raised)
    }

    private var lightboxCanvas: some View {
        ZStack(alignment: .bottomLeading) {
            ToolrollPalette.ground

            Group {
                if mode == .diff {
                    ZStack {
                        Image(nsImage: afterImage)
                            .resizable()
                            .aspectRatio(contentMode: .fit)
                            .opacity(0.65)
                        if let heat = visualDiff?.heatmapImage {
                            let heatNS = NSImage(cgImage: heat, size: NSSize(width: heat.width, height: heat.height))
                            Image(nsImage: heatNS)
                                .resizable()
                                .aspectRatio(contentMode: .fit)
                        }
                    }
                } else {
                    Image(nsImage: showingBefore ? beforeImage : afterImage)
                        .resizable()
                        .aspectRatio(contentMode: .fit)
                }
            }
            .padding(18)
            .scaleEffect(zoomScale)
            .offset(panOffset)
            .gesture(
                DragGesture()
                    .onChanged { value in
                        guard zoomScale > 1.0 else { return }
                        panOffset = CGSize(
                            width: dragStartOffset.width + value.translation.width,
                            height: dragStartOffset.height + value.translation.height
                        )
                    }
                    .onEnded { _ in
                        dragStartOffset = panOffset
                    }
            )
            .onTapGesture(count: 2) {
                withAnimation(WorkspaceThemeEngine.shared.snappyAnimation) {
                    if zoomScale > 1.0 {
                        zoomScale = 1.0
                        panOffset = .zero
                        dragStartOffset = .zero
                    } else {
                        zoomScale = 2.0
                    }
                }
            }

            Text(mode == .diff ? "Pixel diff" : (showingBefore ? beforeLabel : afterLabel))
                .font(.system(size: 11, weight: .semibold))
                .padding(.horizontal, 9)
                .padding(.vertical, 4)
                .background(ToolrollPalette.paper, in: RoundedRectangle(cornerRadius: 4))
                .padding(14)
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .clipped()
    }

    private var lightboxFooter: some View {
        HStack(spacing: 12) {
            Text("Use ← and → to flip Before and After at the same zoom and position. Double-click to zoom.")
                .font(.system(size: 11))
                .foregroundStyle(ToolrollPalette.muted)
            Spacer()
            Button(mode == .diff ? "Show Frame" : "Show Pixel Diff") {
                mode = mode == .diff ? .sideBySide : .diff
            }
            .buttonStyle(KitButtonStyle(.ghost, compact: true))
        }
        .padding(.horizontal, 16)
        .padding(.vertical, 8)
        .background(ToolrollPalette.raised)
    }
}

public struct PinnedScreenPreviewCard: View {
    public let routeLabel: String
    public let image: NSImage
    public let pinXFrac: Double
    public let pinYFrac: Double
    public let onOpenCanvas: () -> Void

    public init(
        routeLabel: String,
        image: NSImage,
        pinXFrac: Double,
        pinYFrac: Double,
        onOpenCanvas: @escaping () -> Void
    ) {
        self.routeLabel = routeLabel
        self.image = image
        self.pinXFrac = pinXFrac
        self.pinYFrac = pinYFrac
        self.onOpenCanvas = onOpenCanvas
    }

    public var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            GeometryReader { geo in
                ZStack {
                    Image(nsImage: image)
                        .resizable()
                        .aspectRatio(contentMode: .fill)
                        .frame(width: geo.size.width, height: geo.size.height)
                        .clipped()

                    Circle()
                        .fill(ToolrollPalette.tint)
                        .frame(width: 12, height: 12)
                        .overlay(Circle().strokeBorder(ToolrollPalette.paper, lineWidth: 2))
                        .shadow(color: Color.black.opacity(0.28), radius: 3, y: 1)
                        .position(
                            x: geo.size.width * min(max(pinXFrac, 0.05), 0.95),
                            y: geo.size.height * min(max(pinYFrac, 0.05), 0.95)
                        )
                }
            }
            .frame(height: 116)
            .clipShape(RoundedRectangle(cornerRadius: 7, style: .continuous))
            .overlay(
                RoundedRectangle(cornerRadius: 7, style: .continuous)
                    .strokeBorder(ToolrollPalette.line, lineWidth: 1)
            )

            HStack(spacing: 6) {
                Text(routeLabel)
                    .font(.system(size: 11, weight: .medium))
                    .foregroundStyle(ToolrollPalette.ink)
                    .lineLimit(1)
                    .truncationMode(.middle)
                Spacer(minLength: 4)
                Button {
                    onOpenCanvas()
                } label: {
                    HStack(spacing: 3) {
                        Text("Open")
                        Image(systemName: "arrow.up.right")
                            .font(.system(size: 9, weight: .semibold))
                    }
                    .font(.system(size: 11, weight: .medium))
                    .foregroundStyle(ToolrollPalette.tint)
                }
                .buttonStyle(.plain)
            }
        }
        .padding(8)
        .background(ToolrollPalette.paper, in: RoundedRectangle(cornerRadius: 9, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: 9, style: .continuous)
                .strokeBorder(ToolrollPalette.line, lineWidth: 1)
        )
    }
}

struct TaskBeforeAfterProofLoader: View {
    @Bindable var store: WorkbenchStore
    let row: WorkRow
    let screenshots: [TaskResultScreenshot]
    let compact: Bool
    let onPinNote: (() -> Void)?

    private struct ProofKey: Equatable {
        let session: UUID
        let task: String
        let shots: [TaskResultScreenshot]
        let baseline: String?
        let latest: String?
        let capture: String?
    }

    private struct Proof {
        let before: NSImage
        let after: NSImage
        let title: String
    }

    @State private var resolved: (key: ProofKey, proof: Proof?)?

    private var linkedPin: CanvasPin? {
        store.linkedCanvasPins(forTaskId: row.id, projectName: row.project).first
    }

    private var linkedArtboard: CanvasArtboard? {
        guard let pin = linkedPin else { return nil }
        return store.linkedCanvasArtboard(for: pin, projectName: row.project)
    }

    private var screenshotPair: (before: TaskResultScreenshot, after: TaskResultScreenshot, title: String)? {
        guard screenshots.count >= 2 else { return nil }
        if let b = screenshots.first(where: { $0.caption.lowercased().contains("before") }),
           let a = screenshots.first(where: { $0.caption.lowercased().contains("after") }),
           b.url != a.url {
            let label = a.caption
                .replacingOccurrences(of: "after", with: "", options: .caseInsensitive)
                .trimmingCharacters(in: CharacterSet.whitespacesAndNewlines.union(CharacterSet(charactersIn: ":-·()")))
            return (b, a, label.isEmpty ? (row.project ?? "Screen update") : label)
        }
        let first = screenshots[0]
        let last = screenshots[screenshots.count - 1]
        guard first.url != last.url else { return nil }
        let label = last.caption.isEmpty ? (row.project ?? "Screen update") : last.caption
        return (first, last, label)
    }

    var body: some View {
        let board = linkedArtboard
        let key = ProofKey(session: store.pageSessionID, task: row.id, shots: screenshots,
                           baseline: board?.baselineImagePath, latest: board?.latestImagePath, capture: board?.captureKey)
        let pair = screenshotPair
        let boardPair = key.baseline != nil && key.latest != nil && key.baseline != key.latest
        let mixed = (key.baseline ?? key.latest) != nil && !screenshots.isEmpty
        if pair != nil || boardPair || mixed {
            Group {
                if let resolved, resolved.key == key {
                    if let proof = resolved.proof {
                        BeforeAfterProofView(
                            title: proof.title.isEmpty ? (row.project ?? "Before and after") : proof.title,
                            beforeImage: proof.before,
                            afterImage: proof.after,
                            compact: compact,
                            onOpenCanvas: { store.openCanvas(for: row.project) },
                            onPinNote: onPinNote
                        )
                    } else {
                        Text("Couldn’t load the comparison.").foregroundStyle(.secondary)
                    }
                } else {
                    Color.clear.accessibilityHidden(true)
                }
            }
            .frame(maxWidth: .infinity, minHeight: compact ? 214 : 286, alignment: .topLeading)
            .task(id: key) {
                let proof = await resolveImages(board: board)
                guard !Task.isCancelled, key.session == store.pageSessionID else { return }
                resolved = (key, proof)
            }
        }
    }

    private func resolveImages(board: CanvasArtboard?) async -> Proof? {
        if let pair = screenshotPair {
            async let bData = store.loadTaskEvidenceImage(urlPath: pair.before.url)
            async let aData = store.loadTaskEvidenceImage(urlPath: pair.after.url)
            let (b, a) = await (bData, aData)
            guard !Task.isCancelled else { return nil }
            if let b, let a, let bImg = NSImage(data: b), let aImg = NSImage(data: a) {
                return Proof(before: bImg, after: aImg, title: pair.title)
            }
        }
        guard let board, let basePath = board.baselineImagePath ?? board.latestImagePath,
              let before = await CanvasThumbnailCache.shared.load(atPath: basePath, maxPixelDimension: 1440) else { return nil }
        if let latest = board.latestImagePath, latest != basePath,
           let after = await CanvasThumbnailCache.shared.load(atPath: latest, maxPixelDimension: 1440, revision: board.captureKey) {
            return Proof(before: before, after: after, title: board.title ?? board.route)
        }
        if let shot = screenshots.first, let data = await store.loadTaskEvidenceImage(urlPath: shot.url),
           !Task.isCancelled, let after = NSImage(data: data) {
            return Proof(before: before, after: after, title: board.title ?? board.route)
        }
        return nil
    }
}
