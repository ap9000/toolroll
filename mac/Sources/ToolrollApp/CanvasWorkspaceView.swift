import AppKit
import SwiftUI
import ToolrollCore
import ToolrollSharedUI
import enum ToolrollShared.CanvasNote
import WebKit

struct CanvasViewportState: Codable, Equatable, Sendable {
    var panWidth: Double
    var panHeight: Double
    var zoom: Double
    var tool: String
}

enum CanvasViewportPersistence {
    static func storageKey(owner: WorkspaceIdentity?, root: String?) -> String? {
        guard let owner, !owner.account.isEmpty, !owner.install.isEmpty, !owner.origin.isEmpty,
              let root, root.hasPrefix("/") else { return nil }
        let scope = [owner.local ? "local" : "remote", owner.origin, owner.install, owner.account, root]
        return "toolroll.canvas.viewport." + scope.map { "\($0.utf8.count).\($0)" }.joined()
    }
}

public struct CanvasWorkspaceView: View {
    @Bindable var store: WorkbenchStore
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.colorScheme) private var colorScheme

    @State private var panOffset: CGSize = .zero
    @State private var dragStartPan: CGSize = .zero
    @State private var zoom: CGFloat = 0.85
    @State private var gestureBaseZoom: CGFloat = 0.85

    @State private var tool: CanvasTool = .select
    @State private var loadedViewportKey: String?
    @State private var isAddingRoute: Bool = false
    @State private var showingLibrary = false
    @State private var newRouteDraft: String = "/"
    @State private var isSubmitBatchOpen: Bool = false
    @State private var isCompareGuideOpen: Bool = false
    @State private var batchGrouping: PinBatchGrouping = .perScreen

    @State private var draftPin: PendingPinDraft? = nil
    @State private var draftPinText: String = ""
    @State private var isSavingPin = false
    @State private var selectedPinId: String? = nil
    @State private var focusedArtboardId: String? = nil

    private struct PendingPinDraft: Equatable {
        let session: UUID
        let artboardId: String
        let route: String
        let path: String
        let xFrac: Double
        let yFrac: Double
        let kind: CanvasPinKind
        let elementName: String?
        let elementSelector: String?
        let elementFile: String?
        let elementLine: Int?
        var appBoardId: String? = nil
    }

    public init(store: WorkbenchStore) {
        self.store = store
    }

    public var body: some View {
        VStack(spacing: 0) {
            canvasControlStrip
            if let problem = store.canvasDraftProblem {
                HStack {
                    Text(problem)
                        .font(.callout)
                        .foregroundStyle(ToolrollPalette.ink)
                        .fixedSize(horizontal: false, vertical: true)
                    Spacer()
                    Button("Dismiss") { store.canvasDraftProblem = nil }
                        .buttonStyle(KitButtonStyle(.ghost, compact: true))
                }
                .padding(.horizontal, 12)
                .padding(.vertical, 6)
                .workspaceStrip(ToolrollPalette.raised)
            }

            GeometryReader { geo in
                ZStack {
                    dotGridBackground(size: geo.size)
                        .gesture(
                            DragGesture()
                                .onChanged { value in
                                    panOffset = CGSize(
                                        width: dragStartPan.width + value.translation.width,
                                        height: dragStartPan.height + value.translation.height
                                    )
                                }
                                .onEnded { _ in
                                    dragStartPan = panOffset
                                    saveViewportState()
                                }
                        )

                    if store.canvasArtboards.isEmpty && store.canvasAppSections.isEmpty {
                        ContentUnavailableView {
                            Label("No screens", systemImage: "rectangle.on.rectangle")
                        } actions: {
                            Button("Add screen") {
                                isAddingRoute = true
                            }
                            .buttonStyle(.borderedProminent)
                        }
                    }

                    ZStack(alignment: .topLeading) {
                        if !store.canvasAppSections.isEmpty {
                            sectionHeaderPlaced(id: "web") { webSectionHeader }
                            ForEach(store.canvasAppSections) { section in
                                sectionHeaderPlaced(id: section.id) { appSectionHeader(section) }
                            }
                        }
                        ForEach(store.canvasArtboards.filter { $0.isHydrating || $0.isLiveInteractive || visible($0, in: geo.size) }) { board in
                            artboardView(board)
                                .position(
                                    x: (board.x + board.width / 2) * zoom + panOffset.width,
                                    y: (board.y + board.height / 2) * zoom + panOffset.height
                                )
                        }
                        ForEach(store.canvasAppArtboards.filter { visible($0, in: geo.size) }) { board in
                            appArtboardView(board)
                                .position(
                                    x: (board.x + board.width / 2) * zoom + panOffset.width,
                                    y: (board.y + board.height / 2) * zoom + panOffset.height
                                )
                        }
                    }
                    .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)

                    if tool == .hand && (!store.canvasArtboards.isEmpty || !store.canvasAppSections.isEmpty) {
                        Color.clear
                            .contentShape(Rectangle())
                            .gesture(
                                DragGesture()
                                    .onChanged { value in
                                        NSCursor.closedHand.set()
                                        panOffset = CGSize(width: dragStartPan.width + value.translation.width,
                                                           height: dragStartPan.height + value.translation.height)
                                    }
                                    .onEnded { _ in
                                        dragStartPan = panOffset
                                        saveViewportState()
                                        NSCursor.openHand.set()
                                    }
                            )
                            .onContinuousHover { phase in
                                switch phase {
                                case .active: NSCursor.openHand.set()
                                case .ended: NSCursor.arrow.set()
                                }
                            }
                            .accessibilityHidden(true)
                    }

                    VStack(spacing: 8) {
                        Spacer()
                        if tool == .compare {
                            compareCanvasGuideBar
                        }
                        floatingDock()
                            .padding(.bottom, 18)
                    }

                    if let focusId = focusedArtboardId,
                       let focusBoard = store.canvasArtboards.first(where: { $0.id == focusId }) {
                        ScreenFocusLightboxView(
                            store: store,
                            board: focusBoard,
                            session: store.canvasSession,
                            startInCompare: tool == .compare,
                            onClose: { focusedArtboardId = nil },
                            onSelectBoard: { nextId in focusedArtboardId = nextId }
                        )
                        .id(store.canvasSession)
                        .transition(.opacity)
                    }
                }
                .clipped()
                .gesture(
                    MagnifyGesture()
                        .onChanged { value in
                            zoom = min(2.0, max(0.3, gestureBaseZoom * value.magnification))
                        }
                        .onEnded { _ in
                            gestureBaseZoom = zoom
                            saveViewportState()
                        }
                )
            }
        }
        .background(ToolrollPalette.ground)
        .focusable()
        .onAppear {
            restoreViewportState()
        }
        .onChange(of: viewportProjectKey) { _, _ in
            restoreViewportState()
        }
        .onChange(of: tool) { _, _ in
            saveViewportState()
        }
        .onChange(of: store.canvasSession) {
            isAddingRoute = false
            newRouteDraft = "/"
            focusedArtboardId = nil
            selectedPinId = nil
            draftPin = nil
            draftPinText = ""
            isSubmitBatchOpen = false
        }
        .task(id: "\(store.selectedProject ?? "")::\(store.activeProject ?? "")::\(store.selectedRow?.project ?? "")") {
            await store.loadCanvasForCurrentProject(reloadTiles: true)
        }
        .alert("Recapture \(store.canvasCaptureProjectName)?", isPresented: Binding(
            get: { store.canvasCaptureConfirmation != nil },
            set: { if !$0 { store.cancelAppRecapture() } }
        )) {
            Button("Recapture") { store.confirmAppRecapture() }
            Button("Cancel", role: .cancel) { store.cancelAppRecapture() }
        } message: {
            Text(store.canvasCaptureConfirmation?.question ?? "")
        }
        .onKeyPress("v") { handleCanvasToolShortcut(.select) }
        .onKeyPress("h") { handleCanvasToolShortcut(.hand) }
        .onKeyPress("c") { handleCanvasToolShortcut(.pin) }
        .onKeyPress("o") { handleCanvasToolShortcut(.options) }
        .onKeyPress("d") { handleCanvasToolShortcut(.compare) }
        .onKeyPress(.escape) {
            if focusedArtboardId != nil {
                focusedArtboardId = nil
                return .handled
            }
            draftPin = nil
            selectedPinId = nil
            tool = .select
            return .handled
        }
    }

    private var viewportProjectKey: String? {
        guard !store.activeProfile.isDemo, store.client != nil else { return nil }
        return CanvasViewportPersistence.storageKey(owner: store.chats.owner, root: store.canvasProjectRoot)
    }

    private func restoreViewportState() {
        loadedViewportKey = viewportProjectKey
        guard let key = viewportProjectKey,
              let data = UserDefaults.standard.data(forKey: key),
              let saved = try? JSONDecoder().decode(CanvasViewportState.self, from: data)
        else {
            panOffset = .zero
            dragStartPan = .zero
            zoom = 0.85
            gestureBaseZoom = 0.85
            tool = .select
            return
        }
        let clampedZoom = CGFloat(min(2.0, max(0.3, saved.zoom)))
        panOffset = CGSize(width: saved.panWidth, height: saved.panHeight)
        dragStartPan = panOffset
        zoom = clampedZoom
        gestureBaseZoom = clampedZoom
        tool = CanvasTool(rawValue: saved.tool) ?? .select
    }

    private func saveViewportState() {
        guard let key = viewportProjectKey, key == loadedViewportKey else { return }
        let state = CanvasViewportState(
            panWidth: Double(panOffset.width),
            panHeight: Double(panOffset.height),
            zoom: Double(zoom),
            tool: tool.rawValue
        )
        if let data = try? JSONEncoder().encode(state) { UserDefaults.standard.set(data, forKey: key) }
    }

    private func handleCanvasToolShortcut(_ next: CanvasTool) -> KeyPress.Result {
        guard focusedArtboardId == nil,
              draftPin == nil,
              !isAddingRoute,
              !isSubmitBatchOpen,
              !(NSApp.keyWindow?.firstResponder is NSTextView)
        else { return .ignored }
        tool = next
        return .handled
    }

    private var canvasControlStrip: some View {
        HStack(spacing: 10) {
            Menu {
                ForEach(store.allProjects, id: \.self) { proj in
                    Button {
                        store.selectedProject = proj
                    } label: {
                        HStack {
                            Text(proj)
                            if store.canvasProjectName == proj { Image(systemName: "checkmark") }
                        }
                    }
                }
                Divider()
                Button("Add Project…") { store.isAddProjectSheetOpen = true }
            } label: {
                HStack(spacing: 5) {
                    Image(systemName: "folder")
                        .font(.system(size: 10.5))
                    Text(store.canvasProjectName.isEmpty ? "Project" : store.canvasProjectName)
                        .font(.system(size: 11.5, weight: .semibold))
                    Image(systemName: "chevron.down")
                        .font(.system(size: 8, weight: .semibold))
                }
                .foregroundStyle(ToolrollPalette.ink)
                .padding(.horizontal, 8)
                .padding(.vertical, 4)
                .background(ToolrollPalette.paper, in: RoundedRectangle(cornerRadius: 5))
            }
            .menuStyle(.borderlessButton)
            .menuIndicator(.hidden)
            .fixedSize()

            if let root = store.canvasProjectRoot, !store.activeProfile.isDemo, store.client != nil {
                Button { showingLibrary = true } label: {
                    Label("Library", systemImage: "books.vertical").labelStyle(.iconOnly)
                }
                .buttonStyle(.borderless)
                .help("Library")
                .sheet(isPresented: $showingLibrary) { CanvasPageLibrary(store: store, repo: root) }
            }

            captureControls

            Picker("Viewport", selection: Binding(
                get: { store.canvasViewport },
                set: { store.arrangeCanvasArtboards(viewport: $0) }
            )) {
                ForEach(CanvasViewportPreset.allCases) { preset in
                    Image(systemName: preset == .desktop ? "macwindow" : "iphone")
                        .accessibilityLabel(preset.rawValue)
                        .help("\(preset.rawValue) (\(Int(preset.logicalWidth))×\(Int(preset.logicalHeight)))")
                        .tag(preset)
                }
            }
            .labelsHidden()
            .pickerStyle(.segmented)
            .fixedSize()

            Button {
                isAddingRoute.toggle()
            } label: {
                HStack(spacing: 4) {
                    Image(systemName: "plus")
                        .font(.system(size: 10, weight: .semibold))
                    Text("Screen")
                }
            }
            .buttonStyle(KitButtonStyle(.ghost, compact: true))
            .popover(isPresented: $isAddingRoute, arrowEdge: .bottom) {
                addScreenPopover
            }

            Spacer()

            HStack(spacing: 8) {
                Text(store.canvasAppArtboards.isEmpty
                     ? "\(store.canvasArtboards.count) screen\(store.canvasArtboards.count == 1 ? "" : "s")"
                     : "\(store.canvasArtboards.count) web · \(store.canvasAppSections.reduce(0) { $0 + $1.surface.screens.count }) app screens")
                    .font(.system(size: 11))
                    .foregroundStyle(ToolrollPalette.muted)
                let published = store.canvasPins.count { !$0.isDraft }
                if published > 0 {
                    Text("· \(published) pin\(published == 1 ? "" : "s")")
                        .font(.system(size: 11))
                        .foregroundStyle(ToolrollPalette.ink)
                }
            }
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 7)
        .background(ToolrollPalette.ground)
    }

    private var staleCount: Int {
        store.canvasArtboards.filter { $0.latestImagePath != nil && $0.cachedStateKey != store.canvasStateKey && !$0.isHydrating }.count
    }

    @ViewBuilder
    private var captureControls: some View {
        if store.captureRoot == nil {
            Text(store.activeProfile.isDemo ? "Capture unavailable in demo" : "Open a local project to capture")
                .font(.caption)
                .foregroundStyle(ToolrollPalette.muted)
        } else {
            if let progress = store.canvasServerProgress {
                ProgressView().controlSize(.small).help(progress)
                Text("Capturing…").font(.caption).help(progress)
            } else if store.canvasTarget != nil || store.canvasServer != nil {
                Button(staleCount > 0 ? "Refresh preview" : "Capture") { store.captureOrSetUp() }
                    .buttonStyle(KitButtonStyle(.ghost, compact: true))
                    .disabled(!store.hydratingBoardIds.isEmpty)
            }
            Menu(store.canvasServer != nil ? "Dev server" : store.canvasTarget != nil ? "HTML files" :
                    store.canvasApprovalDigest != nil ? "Review target" : "Set up capture") {
                Button("Dev server…") { store.chooseCanvasServer() }
                Button("HTML files…") { store.chooseCanvasFiles() }
                if store.canvasApprovalDigest != nil {
                    Button("Remove access") { store.revokeCanvasFiles() }
                }
            }
            .fixedSize()
        }
    }

    private var addScreenPopover: some View {
        VStack(alignment: .leading, spacing: 10) {
            Text("Add screen")
                .font(.system(size: 12.5, weight: .semibold))
                .foregroundStyle(ToolrollPalette.ink)

            HStack(spacing: 6) {
                TextField("/pricing", text: $newRouteDraft)
                    .textFieldStyle(.plain)
                    .font(.system(size: 12, design: .monospaced))
                    .padding(.horizontal, 8)
                    .padding(.vertical, 5)
                    .background(ToolrollPalette.composer, in: RoundedRectangle(cornerRadius: 4))
                    .frame(width: 175)
                    .onSubmit { addCustomRoute() }
                Button("Add") { addCustomRoute() }
                    .buttonStyle(KitButtonStyle(.primary, compact: true))
            }

            if !store.remainingDiscoveredRoutes.isEmpty {
                Text("Discovered in repository")
                    .font(.system(size: 10, weight: .semibold))
                    .foregroundStyle(ToolrollPalette.muted)
                ScrollView {
                    VStack(alignment: .leading, spacing: 3) {
                        ForEach(store.remainingDiscoveredRoutes.prefix(12)) { entry in
                            Button {
                                store.addCanvasArtboard(route: entry.route, path: entry.path, sourceFile: entry.sourceFile, viewport: store.canvasViewport)
                                isAddingRoute = false
                            } label: {
                                HStack {
                                    Text(entry.route)
                                        .font(.system(size: 11.5, design: .monospaced))
                                        .foregroundStyle(ToolrollPalette.ink)
                                    Spacer()
                                    if let f = entry.sourceFile {
                                        Text((f as NSString).lastPathComponent)
                                            .font(.system(size: 10, design: .monospaced))
                                            .foregroundStyle(ToolrollPalette.muted)
                                    }
                                }
                                .padding(.horizontal, 8)
                                .padding(.vertical, 5)
                                .background(ToolrollPalette.raised, in: RoundedRectangle(cornerRadius: 4))
                            }
                            .buttonStyle(.plain)
                        }
                    }
                }
                .frame(maxHeight: 170)
            }
        }
        .padding(12)
        .frame(width: 260)
        .background(ToolrollPalette.paper)
    }

    private func addCustomRoute() {
        let cleaned = newRouteDraft.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !cleaned.isEmpty else { return }
        let path = cleaned.hasPrefix("/") ? cleaned : "/\(cleaned)"
        store.addCanvasArtboard(route: path, path: path, viewport: store.canvasViewport)
        newRouteDraft = "/"
        isAddingRoute = false
    }

    private func dotGridBackground(size: CGSize) -> some View {
        Canvas { context, canvasSize in
            let step = max(14.0, 24.0 * zoom)
            let ox = panOffset.width.truncatingRemainder(dividingBy: step)
            let oy = panOffset.height.truncatingRemainder(dividingBy: step)
            let dotColor = ToolrollPalette.line
            var dots = Path()
            var y = oy
            while y < canvasSize.height {
                var x = ox
                while x < canvasSize.width {
                    dots.addEllipse(in: CGRect(x: x - 0.9, y: y - 0.9, width: 1.8, height: 1.8))
                    x += step
                }
                y += step
            }
            context.fill(dots, with: .color(dotColor))
        }
        .frame(width: size.width, height: size.height)
        .background(ToolrollPalette.ground)
    }

    private func visible(_ board: CanvasArtboard, in size: CGSize) -> Bool {
        let frame = CGRect(x: board.x * zoom + panOffset.width, y: board.y * zoom + panOffset.height,
                           width: board.width * zoom, height: board.height * zoom)
        return frame.intersects(CGRect(origin: .zero, size: size).insetBy(dx: -100, dy: -100))
    }

    private func artboardView(_ board: CanvasArtboard) -> some View {
        let session = store.canvasSession
        let pinsForBoard = store.canvasPins(on: board)
        let scaledW = board.width * zoom
        let scaledH = board.height * zoom
        let needsWebView = board.isLiveInteractive || board.isHydrating
        let inspectorOn = board.isLiveInteractive && (tool == .pin || tool == .options)

        return VStack(alignment: .leading, spacing: 6) {
            HStack(spacing: 6) {
                Text(board.route)
                    .font(.system(size: max(10, 11.5 * zoom), weight: .semibold, design: .monospaced))
                    .foregroundStyle(ToolrollPalette.ink)
                    .lineLimit(1)

                if let src = board.sourceFile {
                    Text((src as NSString).lastPathComponent)
                        .font(.system(size: max(9, 10 * zoom), design: .monospaced))
                        .foregroundStyle(ToolrollPalette.secondary(0.8))
                        .lineLimit(1)
                }

                let published = pinsForBoard.count { !$0.isDraft }
                if published > 0 {
                    Label("\(published)", systemImage: "pin").font(.callout).foregroundStyle(.secondary)
                }

                Spacer()

                Button {
                    store.toggleArtboardLive(id: board.id)
                } label: {
                    HStack(spacing: 4) {
                        if board.isHydrating { StatusGlyph(tone: .running) }
                        Text(board.isLiveInteractive ? "Preview" : (board.isHydrating ? "Rendering…" : board.latestImagePath == nil ? "Empty" : "Saved"))
                            .font(.system(size: 10))
                            .foregroundStyle(ToolrollPalette.muted)
                    }
                }
                .buttonStyle(.plain)
                .disabled(store.canvasPage(board) == nil)
            }
            .frame(width: scaledW)
            .contentShape(Rectangle())
            .gesture(
                DragGesture()
                    .onChanged { val in
                        store.moveCanvasArtboard(id: board.id, dx: val.translation.width / zoom, dy: val.translation.height / zoom)
                    }
            )

            ZStack(alignment: .topLeading) {
                if tool == .compare, !board.isHydrating,
                   let basePath = board.baselineImagePath,
                   let latestPath = board.latestImagePath,
                   let baseImg = CanvasThumbnailCache.shared.image(atPath: basePath, maxPixelDimension: 1080),
                   let latestImg = CanvasThumbnailCache.shared.image(atPath: latestPath, maxPixelDimension: 1080, revision: board.captureKey) {
                    beforeAfterScrubView(board: board, before: baseImg, after: latestImg, width: scaledW, height: scaledH)
                } else if needsWebView, let target = store.canvasTarget, let page = store.canvasPage(board) {
                    let logW = store.canvasViewport.logicalWidth
                    let logH = store.canvasViewport.logicalHeight
                    let scale = scaledW / logW

                    let state = store.canvasStateKey
                    let viewport = store.canvasViewport
                    ScaledLiveArtboardWebView(
                        target: target, page: page,
                        logicalWidth: logW,
                        logicalHeight: logH,
                        autoCaptureOnLoad: board.isHydrating,
                        inspectorEnabled: inspectorOn,
                        onSnapshotPNG: { pngData in
                            guard session == store.canvasSession else { return }
                            store.saveArtboardSnapshot(boardId: board.id, digest: target.digest, state: state, viewport: viewport, pngData: pngData)
                        },
                        onInspectClick: { hit in
                            draftPin = PendingPinDraft(
                                session: session,
                                artboardId: board.id,
                                route: board.route,
                                path: board.path,
                                xFrac: hit.xFrac,
                                yFrac: hit.yFrac,
                                kind: tool == .options ? .options : .change,
                                elementName: hit.elementName,
                                elementSelector: hit.selector,
                                elementFile: hit.file ?? board.sourceFile,
                                elementLine: hit.line
                            )
                            draftPinText = ""
                            selectedPinId = nil
                        }
                    )
                    .id(target.digest + state + viewport.id + page.path + String(board.isHydrating))
                    .frame(width: logW, height: logH)
                    .scaleEffect(scale, anchor: .topLeading)
                    .frame(width: scaledW, height: scaledH, alignment: .topLeading)
                    .clipped()
                    .allowsHitTesting(board.isLiveInteractive)
                } else if let imgPath = board.latestImagePath, let img = CanvasThumbnailCache.shared.image(atPath: imgPath, maxPixelDimension: 1080, revision: board.captureKey) {
                    Image(nsImage: img)
                        .resizable()
                        .aspectRatio(contentMode: .fill)
                        .frame(width: scaledW, height: scaledH)
                        .clipped()
                } else if let path = board.latestImagePath,
                          CanvasThumbnailCache.shared.waiting(for: path, pixels: 1080, revision: board.captureKey) {
                    ToolrollPalette.codeBg.frame(width: scaledW, height: scaledH)
                } else {
                    VStack(spacing: 8) {
                        Text(board.route)
                            .font(.system(size: 13, weight: .semibold, design: .monospaced))
                            .foregroundStyle(ToolrollPalette.ink)
                        if store.activeProfile.isDemo {
                            Button("Add screen") { isAddingRoute = true }
                                .buttonStyle(KitButtonStyle(.ghost, compact: true))
                        } else if store.captureRoot != nil && store.canvasTarget == nil && store.canvasServer == nil {
                            captureControls
                        } else if store.canvasPage(board) != nil || store.canvasServer?.routes.contains(board.path) == true {
                            Button("Capture") { store.captureOrSetUp() }
                                .buttonStyle(KitButtonStyle(.primary, compact: true))
                                .disabled(!store.hydratingBoardIds.isEmpty || store.canvasServerProgress != nil)
                        } else {
                            Text(store.captureRoot == nil ? "Open a local project to capture" : "Screen unavailable in this project")
                                .font(.caption).foregroundStyle(ToolrollPalette.muted)
                        }
                    }
                    .frame(width: scaledW, height: scaledH)
                    .background(ToolrollPalette.codeBg)
                }

                if tool == .compare && board.baselineImagePath == nil {
                    VStack {
                        Spacer()
                        HStack(spacing: 6) {
                            Text("No Before baseline")
                                .font(.system(size: 10.5, weight: .medium))
                                .foregroundStyle(ToolrollPalette.muted)
                            if board.latestImagePath != nil {
                                Button("Set baseline") {
                                    _ = store.setArtboardBaselineCheckpoint(boardId: board.id)
                                }
                                .buttonStyle(KitButtonStyle(.primary, compact: true))
                                .help("Lock this screen's current snapshot as its Before checkpoint")
                            }
                            Button("Open compare") {
                                focusedArtboardId = board.id
                            }
                            .buttonStyle(KitButtonStyle(.ghost, compact: true))
                            .help("Open full Compare view to compare against a Reference image or Live tweaks")
                        }
                        .padding(.horizontal, 10)
                        .padding(.vertical, 6)
                        .background(ToolrollPalette.paper.opacity(0.95), in: Capsule())
                        .padding(.bottom, 10)
                    }
                    .frame(width: scaledW, height: scaledH)
                }

                if (tool == .pin || tool == .options) && !inspectorOn {
                    Color.clear
                        .contentShape(Rectangle())
                        .onTapGesture { location in
                            let xFrac = Double(location.x / max(1, scaledW))
                            let yFrac = Double(location.y / max(1, scaledH))
                            draftPin = PendingPinDraft(
                                session: session,
                                artboardId: board.id,
                                route: board.route,
                                path: board.path,
                                xFrac: xFrac,
                                yFrac: yFrac,
                                kind: tool == .options ? .options : .change,
                                elementName: nil,
                                elementSelector: nil,
                                elementFile: board.sourceFile,
                                elementLine: nil
                            )
                            draftPinText = ""
                            selectedPinId = nil
                        }
                }

                ForEach(Array(pinsForBoard.enumerated()), id: \.element.id) { idx, pin in
                    pinMarker(pin: pin, index: idx + 1)
                        .position(x: pin.xFrac * scaledW, y: pin.yFrac * scaledH)
                }

                if let draft = draftPin, draft.artboardId == board.id {
                    Circle()
                        .fill(draft.kind == .options ? ToolrollPalette.live : ToolrollPalette.ink)
                        .frame(width: 14, height: 14)
                        .position(x: draft.xFrac * scaledW, y: draft.yFrac * scaledH)
                        .popover(isPresented: Binding(
                            get: { draftPin?.artboardId == board.id },
                            set: { if !$0 { draftPin = nil } }
                        ), arrowEdge: .trailing) {
                            draftPinPopover(draft)
                        }
                }
            }
            .frame(width: scaledW, height: scaledH)
            .background(ToolrollPalette.paper)
            .clipShape(RoundedRectangle(cornerRadius: 7, style: .continuous))
            .overlay {
                if board.isLiveInteractive {
                    RoundedRectangle(cornerRadius: 7).strokeBorder(ToolrollPalette.live, lineWidth: 2)
                }
            }
            .onTapGesture {
                if tool == .select {
                    withAnimation(reduceMotion ? nil : .easeOut(duration: DesignTokens.motionFast)) {
                        focusedArtboardId = board.id
                    }
                }
            }
        }
    }

    private func beforeAfterScrubView(board: CanvasArtboard, before: NSImage, after: NSImage, width: CGFloat, height: CGFloat) -> some View {
        let splitX = CGFloat(board.compareSplit) * width
        return ZStack(alignment: .topLeading) {
            Image(nsImage: after)
                .resizable()
                .aspectRatio(contentMode: .fill)
                .frame(width: width, height: height)
                .clipped()

            Image(nsImage: before)
                .resizable()
                .aspectRatio(contentMode: .fill)
                .frame(width: width, height: height)
                .clipped()
                .mask(
                    Rectangle()
                        .frame(width: max(0, splitX), height: height)
                        .frame(width: width, height: height, alignment: .leading)
                )

            Rectangle()
                .fill(ToolrollPalette.ink)
                .frame(width: 1.5, height: height)
                .offset(x: splitX)

            HStack {
                Text("Before · \(store.canvasBaselineKey.prefix(7))")
                    .font(.system(size: 9, weight: .bold, design: .monospaced))
                    .padding(.horizontal, 5)
                    .padding(.vertical, 2)
                    .background(ToolrollPalette.paper.opacity(0.9), in: RoundedRectangle(cornerRadius: 3))
                Spacer()
                Text("After · \(store.canvasStateKey.prefix(7))")
                    .font(.system(size: 9, weight: .bold, design: .monospaced))
                    .padding(.horizontal, 5)
                    .padding(.vertical, 2)
                    .background(ToolrollPalette.paper.opacity(0.9), in: RoundedRectangle(cornerRadius: 3))
            }
            .foregroundStyle(ToolrollPalette.ink)
            .padding(8)
        }
        .contentShape(Rectangle())
        .gesture(
            DragGesture(minimumDistance: 0)
                .onChanged { val in
                    let next = min(0.98, max(0.02, Double(val.location.x / max(1, width))))
                    store.setArtboardCompareSplit(id: board.id, split: next)
                }
        )
    }

    private func pinNote(_ pin: CanvasPin) -> some View {
        ViewThatFits(in: .vertical) {
            Text(pin.body).fixedSize(horizontal: false, vertical: true)
            ScrollView { Text(pin.body).fixedSize(horizontal: false, vertical: true) }
        }
        .frame(maxHeight: 240, alignment: .topLeading)
        .fixedSize(horizontal: false, vertical: true)
        .font(.system(size: 12.5))
        .foregroundStyle(ToolrollPalette.ink)
    }

    private func pinMarker(pin: CanvasPin, index: Int) -> some View {
        let statusTone = store.statusTone(forPin: pin)
        let fillColor: Color = {
            if pin.isDraft { return ToolrollPalette.warning }
            switch statusTone {
            case .needs: return ToolrollPalette.ink
            case .running: return ToolrollPalette.live
            case .finished: return ToolrollPalette.success
            case .failed: return ToolrollPalette.danger
            default: return pin.kind == .options ? ToolrollPalette.live : ToolrollPalette.ink
            }
        }()

        return Button {
            selectedPinId = (selectedPinId == pin.id) ? nil : pin.id
        } label: {
            Text(pin.kind == .options ? "O" : "\(index)")
                .font(.system(size: 10, weight: .bold))
                .foregroundStyle(ToolrollPalette.inverseInk)
                .frame(width: 22, height: 22)
                .background(fillColor, in: Circle())
        }
        .buttonStyle(.plain)
        .popover(isPresented: Binding(
            get: { selectedPinId == pin.id },
            set: { if !$0 { selectedPinId = nil } }
        ), arrowEdge: .trailing) {
            VStack(alignment: .leading, spacing: 10) {
                HStack(spacing: 6) {
                    StatusChip(tone: statusTone, label: store.canvasPinLabel(pin))
                    Text(pin.elementName ?? pin.artboardRoute)
                        .font(.system(size: 11))
                        .foregroundStyle(ToolrollPalette.muted)
                        .lineLimit(1)
                    Spacer()
                }

                if pin.layoutUnknown {
                    Text("Layout unknown").font(.caption).foregroundStyle(ToolrollPalette.muted)
                }
                pinNote(pin)

                if let file = pin.elementFile {
                    Text(pin.elementLine.map { "\(file):\($0)" } ?? file)
                        .font(.system(size: 10.5, design: .monospaced))
                        .foregroundStyle(ToolrollPalette.muted)
                }

                HStack(spacing: 8) {
                    if let taskId = store.canvasTask(for: pin)?.id {
                        Button("Open Task →") {
                            selectedPinId = nil
                            store.workspaceMode = .workbench
                            Task { await store.selectTask(taskId) }
                        }
                        .buttonStyle(KitButtonStyle(.primary, compact: true))
                    } else if pin.canSubmit {
                        Button(pin.kind == .options ? "Request options" : "Create task") {
                            selectedPinId = nil
                            Task { [sender = store.sender] in await store.submitPins([pin], grouping: .perPin, from: sender) }
                        }
                        .buttonStyle(KitButtonStyle(.primary, compact: true))

                        Button("Remove") {
                            selectedPinId = nil
                            store.deleteCanvasPin(id: pin.id)
                        }
                        .buttonStyle(KitButtonStyle(.ghost, compact: true))
                    }
                    Spacer()
                }
                .disabled(store.filingCanvasPins)
            }
            .padding(14)
            .frame(width: 290)
            .background(ToolrollPalette.paper)
        }
    }

    private func draftPinPopover(_ draft: PendingPinDraft) -> some View {
        VStack(alignment: .leading, spacing: 10) {
            HStack {
                Text(draft.kind == .options ? "Explore UI options (A–D)" : "Add pin")
                    .font(.system(size: 12.5, weight: .semibold))
                    .foregroundStyle(ToolrollPalette.ink)
                Spacer()
                Text(draft.elementName ?? draft.route)
                    .font(.system(size: 10.5))
                    .foregroundStyle(ToolrollPalette.muted)
                    .lineLimit(1)
            }

            if let f = draft.elementFile {
                Text(draft.elementLine.map { "\(f):\($0)" } ?? f)
                    .font(.system(size: 10.5, design: .monospaced))
                    .foregroundStyle(ToolrollPalette.muted)
            }

            TextField(
                draft.kind == .options
                    ? "Ask agent for 2–4 visual options…"
                    : "Describe the UI change…",
                text: $draftPinText,
                axis: .vertical
            )
            .textFieldStyle(.plain)
            .font(.system(size: 12.5))
            .lineLimit(2...5)
            .padding(8)
            .background(ToolrollPalette.composer, in: RoundedRectangle(cornerRadius: 5))

            if let message = CanvasNote.notice(draftPinText) {
                Text(message)
                    .font(.system(size: 11.5))
                    .foregroundStyle(CanvasNote.tooLong(draftPinText) ? ToolrollPalette.danger : ToolrollPalette.muted)
                    .fixedSize(horizontal: false, vertical: true)
            }

            HStack {
                Button(draft.kind == .options ? "Request options" : "Create task") {
                    commitDraftPin(draft, fileImmediately: true)
                }
                .buttonStyle(KitButtonStyle(.ghost, compact: true))
                .keyboardShortcut(.return, modifiers: [.command])

                Spacer()

                Button("Save draft") {
                    commitDraftPin(draft, fileImmediately: false)
                }
                .buttonStyle(KitButtonStyle(.primary, compact: true))
            }
            .disabled(isSavingPin || store.filingCanvasPins || draftPinText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || CanvasNote.tooLong(draftPinText))
        }
        .padding(14)
        .frame(width: 315)
        .background(ToolrollPalette.paper)
    }

    private func commitDraftPin(_ draft: PendingPinDraft, fileImmediately: Bool) {
        let body = draftPinText
        guard !body.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty, !CanvasNote.tooLong(body) else { return }
        guard !isSavingPin, let pin = store.prepareCanvasPin(
            session: draft.session, route: draft.route, path: draft.path, xFrac: draft.xFrac, yFrac: draft.yFrac,
            kind: draft.kind, body: body, elementName: draft.elementName, elementSelector: draft.elementSelector,
            elementFile: draft.elementFile, elementLine: draft.elementLine, appBoardId: draft.appBoardId
        ) else { return }
        isSavingPin = true
        Task {
            defer { isSavingPin = false }
            await store.saveCanvasPin(pin, fileImmediately: fileImmediately) {
                guard draftPin == draft, draftPinText == body else { return }
                draftPin = nil
                draftPinText = ""
            }
            if draft.session == store.canvasSession, store.notice?.kind == .refusal {
                store.canvasDraftProblem = store.notice?.message
            }
        }
    }

    private func floatingDock() -> some View {
        HStack(spacing: 4) {
            dockToolButton(.select, icon: "cursorarrow", key: "V")
            dockToolButton(.hand, icon: "hand.raised", key: "H")
            dockDivider
            dockToolButton(.pin, icon: "plus.bubble", key: "C")
            dockToolButton(.options, icon: "square.grid.2x2", key: "O")
            dockToolButton(.compare, icon: "rectangle.split.2x1", key: "D")
            dockDivider
            dockIconButton("rectangle.3.group", help: "Arrange screens") {
                store.arrangeCanvasArtboards(viewport: store.canvasViewport)
                panOffset = .zero
                dragStartPan = .zero
                zoom = 0.85
                gestureBaseZoom = 0.85
                saveViewportState()
            }
            dockIconButton("minus", help: "Zoom out") {
                zoom = max(0.35, zoom - 0.15)
                gestureBaseZoom = zoom
                saveViewportState()
            }
            Button {
                zoom = 1.0
                gestureBaseZoom = 1.0
                panOffset = .zero
                dragStartPan = .zero
                saveViewportState()
            } label: {
                Text("\(Int(zoom * 100))%")
                    .font(.system(size: 12, weight: .medium).monospacedDigit())
                    .foregroundStyle(ToolrollPalette.ink.opacity(0.85))
                    .frame(width: 46, height: 36)
                    .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .help("Reset zoom to 100%")
            dockIconButton("plus", help: "Zoom in") {
                zoom = min(2.0, zoom + 0.15)
                gestureBaseZoom = zoom
                saveViewportState()
            }

            if !store.draftCanvasPins.isEmpty {

                Button {
                    isSubmitBatchOpen.toggle()
                } label: {
                    Text(store.draftCanvasPins.count == 1 ? "Review draft" : "Review \(store.draftCanvasPins.count) drafts")
                        .font(.system(size: 11.5, weight: .semibold))
                }
                .buttonStyle(KitButtonStyle(.primary))
                .disabled(store.filingCanvasPins)
                .popover(isPresented: $isSubmitBatchOpen, arrowEdge: .top) {
                    VStack(alignment: .leading, spacing: 10) {
                        Text(store.draftCanvasPins.count == 1 ? "Draft pin" : "\(store.draftCanvasPins.count) draft pins")
                            .font(.system(size: 13, weight: .semibold))
                            .foregroundStyle(ToolrollPalette.ink)

                        if store.draftCanvasPins.count == 1, let pin = store.draftCanvasPins.first {
                            pinNote(pin).frame(width: 290, alignment: .leading)
                        } else {
                            HStack(spacing: 4) {
                                ForEach(PinBatchGrouping.allCases) { g in
                                    let active = batchGrouping == g
                                    Button {
                                        batchGrouping = g
                                    } label: {
                                        Text(g.rawValue)
                                            .font(.system(size: 11, weight: active ? .semibold : .regular))
                                            .foregroundStyle(active ? ToolrollPalette.ink : ToolrollPalette.muted)
                                            .padding(.horizontal, 8)
                                            .padding(.vertical, 4)
                                            .background(active ? ToolrollPalette.paper : Color.clear, in: RoundedRectangle(cornerRadius: 4))
                                            .contentShape(Rectangle())
                                    }
                                    .buttonStyle(.plain)
                                }
                            }
                            .padding(2)
                            .background(ToolrollPalette.ground, in: RoundedRectangle(cornerRadius: 6))
                        }

                        HStack {
                            Spacer()
                            let drafts = store.draftCanvasPins
                            let action = drafts.first?.kind == .options ? "Request options" : "Create task"
                            Button(drafts.count == 1 ? action : "Create tasks") {
                                isSubmitBatchOpen = false
                                Task { [sender = store.sender] in await store.submitPins(drafts, grouping: batchGrouping, from: sender) }
                            }
                            .buttonStyle(KitButtonStyle(.primary, compact: true))
                        }
                    }
                    .padding(14)
                    .background(ToolrollPalette.paper)
                }
            }
        }
        .padding(6)
        .toolrollGlassPanel(cornerRadius: 16, interactive: true)
        .shadow(color: Color.black.opacity(colorScheme == .dark ? 0.40 : 0.12), radius: 24, y: 8)
    }

    private var compareCanvasGuideBar: some View {
        let readyCount = store.canvasArtboards.filter { $0.baselineImagePath != nil && $0.latestImagePath != nil }.count
        let capturableCount = store.canvasArtboards.filter { $0.latestImagePath != nil }.count

        return HStack(spacing: 8) {
            Image(systemName: "rectangle.lefthalf.inset.filled.arrow.left")
                .font(.system(size: 11))
                .foregroundStyle(ToolrollPalette.ink)

            if readyCount > 0 {
                Text("Compare · Drag the vertical split on any screen, or click a screen for Side-by-Side, Pixel Diff & Reference mockups")
                    .font(.system(size: 11.5))
                    .foregroundStyle(ToolrollPalette.ink.opacity(0.88))
                    .lineLimit(1)
            } else {
                Text("Compare · Lock a Before checkpoint first, or open a screen to compare against a Reference image")
                    .font(.system(size: 11.5))
                    .foregroundStyle(ToolrollPalette.ink.opacity(0.88))
                    .lineLimit(1)
            }

            if capturableCount > 0 {
                Button(readyCount > 0 ? "Update baselines" : "Lock current as before") {
                    var locked = 0
                    for b in store.canvasArtboards where b.latestImagePath != nil {
                        if store.setArtboardBaselineCheckpoint(boardId: b.id) { locked += 1 }
                    }
                    if locked > 0 {
                        store.notice = WorkbenchNotice(kind: .info, message: "Locked \(locked) \(locked == 1 ? "screen" : "screens") as Before baseline.")
                    }
                }
                .buttonStyle(KitButtonStyle(readyCount > 0 ? .ghost : .primary, compact: true))
                .help("Save each screen's current snapshot as its Before checkpoint for future diffs")
            }

            Button {
                isCompareGuideOpen.toggle()
            } label: {
                Image(systemName: "questionmark.circle")
                    .font(.system(size: 12.5))
                    .foregroundStyle(ToolrollPalette.muted)
                    .frame(width: 22, height: 22)
                    .contentShape(Circle())
            }
            .buttonStyle(.plain)
            .help("How Compare works")
            .popover(isPresented: $isCompareGuideOpen, arrowEdge: .top) {
                VStack(alignment: .leading, spacing: 8) {
                    Text("How Visual Compare Works")
                        .font(.system(size: 13, weight: .semibold))
                        .foregroundStyle(ToolrollPalette.ink)
                    Text("1. Lock before: click Lock current as before (or start a pinned task — Toolroll locks Before automatically).")
                        .font(.system(size: 11.5))
                        .foregroundStyle(ToolrollPalette.muted)
                        .fixedSize(horizontal: false, vertical: true)
                    Text("2. Scrub on Canvas: Drag the vertical line on any artboard left or right to compare Before vs After.")
                        .font(.system(size: 11.5))
                        .foregroundStyle(ToolrollPalette.muted)
                        .fixedSize(horizontal: false, vertical: true)
                    Text("3. Full Compare: Click any screen to unlock Side-by-Side, Pixel Diff heatmap, and Reference Mockup overlay (pick a Figma PNG or paste a screenshot).")
                        .font(.system(size: 11.5))
                        .foregroundStyle(ToolrollPalette.muted)
                        .fixedSize(horizontal: false, vertical: true)
                }
                .padding(14)
                .frame(width: 330)
                .background(ToolrollPalette.paper)
            }
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 6)
        .toolrollGlassCapsule(interactive: true)
    }

    private func dockToolHelp(_ t: CanvasTool, key: String) -> String {
        switch t {
        case .select:
            return "Select (\(key)) — click a screen to focus it, drag its header to arrange"
        case .hand:
            return "Hand (\(key)) — drag anywhere to move around the canvas"
        case .pin:
            return "Pin Change (\(key)) — click any element on a screen to file a targeted UI task"
        case .options:
            return "Design Options (\(key)) — pin a request to explore multiple visual directions"
        case .compare:
            return "Compare Before / After (\(key)) — drag the vertical wipe across screens, or click a screen for Side-by-Side, Pixel Diff & Reference mockups"
        }
    }

    private var dockDivider: some View {
        HairlineDivider(vertical: true)
            .frame(height: 22)
            .padding(.horizontal, 4)
    }

    private func dockToolButton(_ t: CanvasTool, icon: String, key: String) -> some View {
        let active = tool == t
        return Button {
            tool = t
        } label: {
            Image(systemName: icon)
                .font(.system(size: 15, weight: .regular))
                .foregroundStyle(active ? ToolrollPalette.live : ToolrollPalette.ink.opacity(0.85))
                .frame(width: 36, height: 36)
                .background(
                    active ? ToolrollPalette.live.opacity(0.16) : Color.clear,
                    in: RoundedRectangle(cornerRadius: 10, style: .continuous)
                )
                .contentShape(RoundedRectangle(cornerRadius: 10, style: .continuous))
                .toolrollHoverSurface(cornerRadius: 10, isSelected: active)
        }
        .buttonStyle(.plain)
        .help(dockToolHelp(t, key: key))
        .accessibilityLabel("\(t.rawValue) tool")
        .accessibilityAddTraits(active ? .isSelected : [])
    }

    private func dockIconButton(_ icon: String, help: String, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            Image(systemName: icon)
                .font(.system(size: 13.5, weight: .regular))
                .foregroundStyle(ToolrollPalette.ink.opacity(0.75))
                .frame(width: 32, height: 36)
                .contentShape(Rectangle())
                .toolrollHoverSurface(cornerRadius: 10, isSelected: false)
        }
        .buttonStyle(.plain)
        .help(help)
        .accessibilityLabel(help)
    }

}

extension CanvasWorkspaceView {
    @ViewBuilder
    fileprivate func sectionHeaderPlaced<Content: View>(id: String, @ViewBuilder content: () -> Content) -> some View {
        let width = store.canvasSectionWidth(id)
        let height = WorkbenchStore.sectionHeaderBand - 18
        let top = store.canvasSectionTop(id)
        content()
            .frame(width: width, height: height, alignment: .leading)
            .scaleEffect(zoom)
            .position(x: (60 + width / 2) * zoom + panOffset.width, y: (top + height / 2) * zoom + panOffset.height)
    }

    fileprivate func sectionTitle(_ title: String) -> some View {
        Text(title)
            .font(.system(size: 15, weight: .semibold))
            .foregroundStyle(ToolrollPalette.ink)
    }

    fileprivate func sectionDetail(_ words: String) -> some View {
        Text(words)
            .font(.system(size: 11.5))
            .foregroundStyle(ToolrollPalette.muted)
            .lineLimit(1)
    }

    fileprivate func staleStatus(_ words: String) -> some View {
        StatusChip(tone: .unknown, label: words)
    }

    fileprivate var webSectionHeader: some View {
        return HStack(spacing: 12) {
            sectionTitle("Web")
            sectionDetail((store.discoveredCanvasRoutes.count > store.canvasArtboards.count
                           ? "\(store.canvasArtboards.count) of \(store.discoveredCanvasRoutes.count) screens"
                           : "\(store.canvasArtboards.count) screens")
                          + (store.canvasHeadCommit.isEmpty ? "" : " · @\(store.canvasHeadCommit.prefix(7))"))
            if staleCount > 0 {
                staleStatus("Preview out of date")
                    .help(staleCount == 1 ? "One screen changed since the last capture." : "\(staleCount) screens changed since the last capture.")
            }
            Spacer(minLength: 0)
        }
    }

    fileprivate func appSectionHeader(_ section: CanvasAppSection) -> some View {
        let run = store.canvasAppCaptureRuns[section.id] ?? .idle
        let appearances = Array(Set(section.surface.screens.flatMap { section.surface.appearances(for: $0) })).sorted { $0 == "light" && $1 != "light" }
        return HStack(spacing: 12) {
            sectionTitle(section.title)
            sectionDetail("\(section.surface.screens.count) screens · \(appearances.joined(separator: " + "))")
            if let index = section.captures?.index {
                sectionDetail("captured \(Self.relativeTime(index.capturedAt)) @ \(index.commit.prefix(7))"
                              + (index.device.map { " · \($0)" } ?? ""))
                    .help("Captured \(index.capturedAt) at \(index.commit) on \(index.device ?? "the Simulator") \(index.os ?? "")")
                if section.isStale {
                    staleStatus("Preview out of date")
                        .help("\(section.surface.paths.joined(separator: ", ")) changed since the last capture.")
                }
            } else {
                sectionDetail("not captured yet")
            }
            Spacer(minLength: 8)
            switch run {
            case .running(let progress):
                HStack(spacing: 6) {
                    ProgressView().controlSize(.small)
                    Text(progress)
                        .font(.system(size: 11.5))
                        .foregroundStyle(ToolrollPalette.ink)
                        .lineLimit(1)
                }
            case .failed(let reason, let log):
                HStack(spacing: 8) {
                    Text("Capture failed: \(reason)")
                        .font(.system(size: 11.5))
                        .foregroundStyle(ToolrollPalette.danger)
                        .lineLimit(1)
                        .truncationMode(.tail)
                        .frame(maxWidth: 420, alignment: .trailing)
                        .help(log.isEmpty ? reason : log)
                        .textSelection(.enabled)
                    Button("Dismiss") { store.dismissAppCaptureFailure(section.id) }
                        .buttonStyle(KitButtonStyle(.ghost, compact: true))
                    recaptureButton(section, label: "Try again", prominent: true)
                }
            case .idle:
                if section.surface.kind == "mac" {
                    sectionDetail("Capture with scripts/canvas-capture-mac.sh").textSelection(.enabled)
                } else {
                    recaptureButton(section, label: section.isStale ? "Refresh preview" : "Recapture", prominent: section.captures == nil || section.isStale)
                }
            }
        }
    }

    fileprivate func recaptureButton(_ section: CanvasAppSection, label: String, prominent: Bool) -> some View {
        Button {
            store.requestAppRecapture(section.id)
        } label: {
            HStack(spacing: 5) {
                Image(systemName: "camera.viewfinder").font(.system(size: 11))
                Text(label)
            }
        }
        .buttonStyle(KitButtonStyle(prominent ? .primary : .ghost, compact: true))
        .help("Builds \(section.surface.label) with Xcode and photographs each screen, light and dark, in its own Simulator (\"Toolroll Canvas\"). Takes a few minutes.")
    }

    static func relativeTime(_ iso: String) -> String {
        let date = DirectChatDateParser.parse(iso)
        guard let date else { return iso }
        let formatter = RelativeDateTimeFormatter()
        formatter.unitsStyle = .short
        return formatter.localizedString(for: date, relativeTo: Date())
    }

    fileprivate func appTileImage(_ board: CanvasArtboard) -> NSImage? {
        guard let path = board.latestImagePath,
              let folder = store.canvasAppSections.first(where: { $0.id == board.surface })?.captures?.folder else { return nil }
        return CanvasThumbnailCache.shared.image(atPath: path, maxPixelDimension: 1080, revision: board.captureKey,
                                                 captureFolder: folder)
    }

    fileprivate func appArtboardView(_ board: CanvasArtboard) -> some View {
        let session = store.canvasSession
        let pins = store.canvasPins(on: board)
        let scaledW = board.width * zoom
        let scaledH = board.height * zoom
        let desktop = board.width > board.height
        let bezel = desktop ? 0 : 5 * zoom
        let screenW = scaledW - bezel * 2
        let screenH = scaledH - bezel * 2
        let pinning = tool == .pin || tool == .options

        return VStack(alignment: .leading, spacing: 6) {
            HStack(spacing: 6) {
                Text(board.title ?? board.route)
                    .font(.system(size: max(10, 11.5 * zoom), weight: .semibold))
                    .foregroundStyle(ToolrollPalette.ink)
                    .lineLimit(1)
                Text((board.appearance ?? "").capitalized)
                    .font(.system(size: max(9, 10 * zoom)))
                    .foregroundStyle(ToolrollPalette.muted)
                let published = pins.count { !$0.isDraft }
                if published > 0 {
                    Label("\(published)", systemImage: "pin").font(.callout).foregroundStyle(.secondary)
                }
                Spacer(minLength: 0)
            }
            .frame(width: scaledW)
            .contentShape(Rectangle())
            .help("\(board.route) · \(board.sourceFile ?? "")")
            .gesture(
                DragGesture()
                    .onChanged { val in
                        store.moveCanvasAppArtboard(id: board.id, dx: val.translation.width / zoom, dy: val.translation.height / zoom)
                    }
            )

            ZStack(alignment: .topLeading) {
                Group {
                    if let img = appTileImage(board) {
                        Image(nsImage: img)
                            .resizable()
                            .aspectRatio(contentMode: desktop ? .fit : .fill)
                            .frame(width: screenW, height: screenH, alignment: .top)
                            .clipped()
                    } else if let path = board.latestImagePath,
                              let folder = store.canvasAppSections.first(where: { $0.id == board.surface })?.captures?.folder,
                              CanvasThumbnailCache.shared.waiting(for: path, pixels: 1080, revision: board.captureKey, captureFolder: folder) {
                        ToolrollPalette.codeBg.frame(width: screenW, height: screenH)
                    } else {
                        VStack(spacing: 6) {
                            Text(board.title ?? board.route)
                                .font(.system(size: 12, weight: .semibold))
                                .foregroundStyle(ToolrollPalette.ink)
                            Text(board.latestImagePath == nil ? "Not captured yet" : "Couldn’t load the preview")
                                .font(.system(size: 11))
                                .foregroundStyle(ToolrollPalette.muted)
                        }
                        .frame(width: screenW, height: screenH)
                        .background(ToolrollPalette.codeBg)
                    }
                }

                if pinning {
                    Color.clear
                        .contentShape(Rectangle())
                        .frame(width: screenW, height: screenH)
                        .onTapGesture { location in
                            draftPin = PendingPinDraft(
                                session: session,
                                artboardId: board.id,
                                route: board.title ?? board.route,
                                path: board.route,
                                xFrac: Double(location.x / max(1, screenW)),
                                yFrac: Double(location.y / max(1, screenH)),
                                kind: tool == .options ? .options : .change,
                                elementName: nil,
                                elementSelector: nil,
                                elementFile: board.sourceFile,
                                elementLine: nil,
                                appBoardId: board.id
                            )
                            draftPinText = ""
                            selectedPinId = nil
                        }
                }

                ForEach(Array(pins.enumerated()), id: \.element.id) { idx, pin in
                    pinMarker(pin: pin, index: idx + 1)
                        .position(x: pin.xFrac * screenW, y: pin.yFrac * screenH)
                }

                if let draft = draftPin, draft.artboardId == board.id {
                    Circle()
                        .fill(ToolrollPalette.ink)
                        .frame(width: 14, height: 14)
                        .position(x: draft.xFrac * screenW, y: draft.yFrac * screenH)
                        .popover(isPresented: Binding(
                            get: { draftPin?.artboardId == board.id },
                            set: { if !$0 { draftPin = nil } }
                        ), arrowEdge: .trailing) {
                            draftPinPopover(draft)
                        }
                }
            }
            .frame(width: screenW, height: screenH)
            .clipShape(RoundedRectangle(cornerRadius: (desktop ? 6 : 24) * zoom, style: .continuous))
            .padding(bezel)
            .background(desktop ? Color.clear : Color.black.opacity(0.88),
                        in: RoundedRectangle(cornerRadius: 29 * zoom, style: .continuous))
        }
    }
}

private struct DOMInspectHit {
    let elementName: String?
    let selector: String?
    let file: String?
    let line: Int?
    let xFrac: Double
    let yFrac: Double
}

private struct ScaledLiveArtboardWebView: NSViewRepresentable {
    let target: CanvasStaticCapture
    let page: CanvasStaticCapture.Page
    let logicalWidth: Double
    let logicalHeight: Double
    let autoCaptureOnLoad: Bool
    let inspectorEnabled: Bool
    let onSnapshotPNG: (Data?) -> Void
    let onInspectClick: (DOMInspectHit) -> Void

    private static let inspectorScript = """
    (function() {
      if (window.__toolrollInspectorInstalled) return;
      window.__toolrollInspectorInstalled = true;
      window.__toolrollInspectOn = false;
      var box = document.createElement('div');
      box.style.cssText = 'position:fixed;pointer-events:none;z-index:2147483647;border:1.5px solid #0d74ce;background:rgba(13,116,206,0.08);display:none;box-sizing:border-box;';
      document.documentElement.appendChild(box);
      document.addEventListener('mousemove', function(e) {
        if (!window.__toolrollInspectOn) { box.style.display = 'none'; return; }
        var el = document.elementFromPoint(e.clientX, e.clientY);
        if (!el || el === box) { box.style.display = 'none'; return; }
        var r = el.getBoundingClientRect();
        box.style.left = r.left + 'px'; box.style.top = r.top + 'px';
        box.style.width = r.width + 'px'; box.style.height = r.height + 'px';
        box.style.display = 'block';
      }, true);
      document.addEventListener('click', function(e) {
        if (!window.__toolrollInspectOn) return;
        e.preventDefault(); e.stopPropagation();
        var el = document.elementFromPoint(e.clientX, e.clientY);
        var name = el ? (el.getAttribute('data-component') || el.tagName.toLowerCase()) : 'page';
        var sel = el ? (el.tagName.toLowerCase() + (el.id ? '#' + el.id : '')) : '';
        var file = null, line = null;
        if (el) {
          var fk = Object.keys(el).find(function(k) { return k.startsWith('__reactFiber$'); });
          if (fk && el[fk]) {
            var cur = el[fk];
            for (var i = 0; i < 8 && cur; i++) {
              if (cur._debugSource) { file = cur._debugSource.fileName; line = cur._debugSource.lineNumber; break; }
              if (cur.type && typeof cur.type === 'function' && cur.type.name) { name = cur.type.name; }
              cur = cur.return;
            }
          }
        }
        window.webkit.messageHandlers.toolrollInspect.postMessage({
          elementName: name, selector: sel, file: file, line: line,
          xFrac: e.clientX / Math.max(1, window.innerWidth),
          yFrac: e.clientY / Math.max(1, window.innerHeight)
        });
      }, true);
    })();
    """

    func makeCoordinator() -> Coordinator {
        Coordinator(
            autoCaptureOnLoad: autoCaptureOnLoad,
            onSnapshotPNG: onSnapshotPNG,
            onInspectClick: onInspectClick
        )
    }

    func makeNSView(context: Context) -> WKWebView {
        let config = CanvasWebViews.configuration()
        config.userContentController.add(context.coordinator, name: "toolrollInspect")
        config.userContentController.addUserScript(WKUserScript(
            source: Self.inspectorScript,
            injectionTime: .atDocumentEnd,
            forMainFrameOnly: true
        ))
        let webView = WKWebView(frame: CGRect(x: 0, y: 0, width: logicalWidth, height: logicalHeight), configuration: config)
        webView.navigationDelegate = context.coordinator
        webView.setValue(false, forKey: "drawsBackground")
        CanvasWebViews.load(webView, target: target, page: page) { onSnapshotPNG(nil) }
        return webView
    }

    func updateNSView(_ webView: WKWebView, context: Context) {
        context.coordinator.autoCaptureOnLoad = autoCaptureOnLoad
        context.coordinator.onSnapshotPNG = onSnapshotPNG
        context.coordinator.onInspectClick = onInspectClick
        guard context.coordinator.inspectorEnabled != inspectorEnabled else { return }
        context.coordinator.inspectorEnabled = inspectorEnabled
        let flag = inspectorEnabled ? "true" : "false"
        webView.evaluateJavaScript("window.__toolrollInspectOn = \(flag);", completionHandler: nil)
    }

    @MainActor
    final class Coordinator: NSObject, WKNavigationDelegate, WKScriptMessageHandler {
        var inspectorEnabled = false
        var autoCaptureOnLoad: Bool
        var onSnapshotPNG: (Data?) -> Void
        var onInspectClick: (DOMInspectHit) -> Void

        init(autoCaptureOnLoad: Bool, onSnapshotPNG: @escaping (Data?) -> Void, onInspectClick: @escaping (DOMInspectHit) -> Void) {
            self.autoCaptureOnLoad = autoCaptureOnLoad
            self.onSnapshotPNG = onSnapshotPNG
            self.onInspectClick = onInspectClick
        }


        func webView(_ webView: WKWebView, decidePolicyFor navigationAction: WKNavigationAction, decisionHandler: @escaping @MainActor (WKNavigationActionPolicy) -> Void) {
            decisionHandler(CanvasWebViews.decide(navigationAction))
        }

        func webView(_ webView: WKWebView, didReceiveServerRedirectForProvisionalNavigation navigation: WKNavigation!) {
            webView.stopLoading()
        }

        func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
            onSnapshotPNG(nil)
        }

        func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) {
            onSnapshotPNG(nil)
        }

        func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
            if inspectorEnabled {
                webView.evaluateJavaScript("window.__toolrollInspectOn = true;", completionHandler: nil)
            }
            guard autoCaptureOnLoad else { return }
            let config = WKSnapshotConfiguration()
            config.rect = webView.bounds
            config.afterScreenUpdates = true
            webView.takeSnapshot(with: config) { image, _ in
                guard let image,
                      let tiff = image.tiffRepresentation,
                      let rep = NSBitmapImageRep(data: tiff),
                      let png = rep.representation(using: .png, properties: [:])
                else { self.onSnapshotPNG(nil); return }
                self.onSnapshotPNG(png)
            }
        }

        func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage) {
            guard inspectorEnabled, message.name == "toolrollInspect",
                  let dict = message.body as? [String: Any]
            else { return }
            let hit = DOMInspectHit(
                elementName: dict["elementName"] as? String,
                selector: dict["selector"] as? String,
                file: dict["file"] as? String,
                line: dict["line"] as? Int,
                xFrac: (dict["xFrac"] as? Double) ?? 0.5,
                yFrac: (dict["yFrac"] as? Double) ?? 0.5
            )
            onInspectClick(hit)
        }
    }
}
