import AppKit
import CryptoKit
import Foundation
import Observation
import ToolrollCore
import enum ToolrollShared.CanvasNote

@MainActor
@Observable
final class MacCanvasStore {
    private(set) var canvasTarget: CanvasStaticCapture?
    private(set) var canvasServer: CanvasServerCapture?
    var canvasServerProgress: String?
    private(set) var canvasApprovalDigest: String?
    private(set) var canvasArtboards: [CanvasArtboard] = []
    private(set) var discoveredCanvasRoutes: [YouiScreenEntry] = []
    private(set) var canvasSession = UUID()
    private var indexes: [String: CanvasPinIndex] = [:]
    private var linkedBoards: [String: [String: CanvasArtboard]] = [:]
    @ObservationIgnored private var pinRead: UUID?
    private(set) var pinRevision = 0
    private(set) var canvasPins: [CanvasPin] = [] {
        didSet {
            if let root = canvasProjectRoot, oldValue != canvasPins {
                pinRevision &+= 1
                indexes[root] = nil
                linkedBoards.removeAll()
                pinRead = nil
            }
        }
    }
    private(set) var filingCanvasPins = false
    var canvasDraftProblem: String?
    private var interruptedCanvasDrafts: [CanvasProject: [CanvasPin]] = [:]
    private(set) var canvasProjectName: String = ""
    private(set) var canvasProjectRoot: String? = nil
    private(set) var canvasStateKey: String = "latest"
    private(set) var canvasBaselineKey: String = "baseline"
    private(set) var canvasViewport: CanvasViewportPreset = .desktop
    private(set) var hydratingBoardIds: Set<String> = []
    var canvasAppSections: [CanvasAppSection] = []
    var canvasAppArtboards: [CanvasArtboard] = []
    var canvasAppCaptureRuns: [String: AppCaptureRunState] = [:]
    var canvasHeadCommit: String = ""
    var canvasCaptureConfirmation: CanvasAppTarget? = nil

    private let filingDirectory: URL

    init(profileStore: ProfileStore) {
        filingDirectory = profileStore.fileURL.deletingLastPathComponent().appendingPathComponent("canvas-filings", isDirectory: true)
    }

    private func canvasTargetProject(in store: WorkbenchStore) -> String {
        store.selectedProject ?? store.activeProject ?? store.selectedRow?.project ?? store.allProjects.first ?? "toolroll"
    }

    private func canvasIsCurrent(in store: WorkbenchStore) -> Bool {
        canvasProjectName.isEmpty ? store.selectedProject == nil : canvasProjectName == canvasTargetProject(in: store)
    }

    func draftCanvasPins(in store: WorkbenchStore) -> [CanvasPin] {
        guard canvasIsCurrent(in: store) else { return [] }
        return canvasPins.filter { $0.isDraft && !$0.awaitingOptions }
    }

    func reset() {
        canvasDraftProblem = nil
        canvasViewport = .desktop
        resetCanvasProject()
    }

    private func resetCanvasProject() {
        canvasAppCaptureRuns = [:]
        canvasServerProgress = nil
        canvasHeadCommit = ""
        canvasStateKey = "latest"
        canvasBaselineKey = "baseline"
        filingCanvasPins = false
        canvasSession = UUID()
        indexes.removeAll()
        linkedBoards.removeAll()
        pinRead = nil
        canvasPins = []
        canvasArtboards = []
        canvasAppArtboards = []
        canvasAppSections = []
        discoveredCanvasRoutes = []
        canvasProjectName = ""
        canvasProjectRoot = nil
        clearCanvasTarget()
        canvasApprovalDigest = nil
        canvasCaptureConfirmation = nil
    }

    private func bindPin(_ pin: CanvasPin) -> CanvasPin {
        var bound = pin
        bound.canvasSession = canvasSession
        bound.projectRoot = canvasProjectRoot
        return bound
    }

    var remainingDiscoveredRoutes: [YouiScreenEntry] {
        let activePaths = Set(canvasArtboards.map(\.path))
        return discoveredCanvasRoutes.filter { !activePaths.contains($0.path) }
    }

    func loadCanvasForCurrentProject(_ store: WorkbenchStore, captureDigest: String? = nil, reloadTiles: Bool = false) async {
        let targetProject = canvasTargetProject(in: store)
        let root = store.resolveLocalProjectRoot(for: targetProject)

        let projectChanged = (canvasProjectRoot != root) || (canvasProjectName != targetProject)
        if projectChanged { resetCanvasProject() }
        canvasProjectName = targetProject
        canvasProjectRoot = root
        let session = canvasSession

        let facts = await Task.detached(priority: .userInitiated) { () -> (git: String, baseline: String, routes: [YouiScreenEntry]?, pins: [CanvasPin], app: [CanvasAppSection], head: String) in
            guard let root else { return ("latest", "baseline", nil, [], [], "") }
            let app = WorkbenchStore.readAppSections(projectRoot: root)
            let appPaths = app.flatMap(\.surface.paths)
            return (YouiCanvasStorage.gitStateKey(projectRoot: root, excluding: appPaths), YouiCanvasStorage.mainBranchKey(projectRoot: root),
                    YouiCanvasStorage.discoverRoutes(projectRoot: root), YouiCanvasStorage.loadPins(projectRoot: root), app,
                    HardenedGit.refusal(in: root) == nil ? (HardenedGit.text(["rev-parse", "--short=10", "HEAD"], in: root) ?? "") : "")
        }.value
        guard session == canvasSession, canvasProjectRoot == root, canvasIsCurrent(in: store), !Task.isCancelled else { return }
        let oldDigest = canvasServer?.digest ?? canvasTarget?.digest
        canvasApprovalDigest = captureRoot(in: store).flatMap { CanvasStaticCapture.savedDigest(project: $0) }
        canvasTarget = captureRoot(in: store).flatMap { CanvasStaticCapture.load(project: $0, matching: captureDigest) }
        canvasServer = captureRoot(in: store).flatMap { CanvasServerCapture.load(project: $0, consolePort: store.canvasConsolePort ?? 0) }
        let activeDigest = canvasServer?.digest ?? canvasTarget?.digest
        if let captureDigest, activeDigest != captureDigest {
            clearCanvasTarget()
            store.notice = WorkbenchNotice(kind: .refusal, message: "Capture settings or files changed. Set up capture again.")
            return
        }
        if let activeDigest, let root {
            UserDefaults.standard.set(canvasServer?.routes ?? canvasTarget?.pages.map(\.path), forKey: "toolroll.canvasSavedPaths|" + root)
            UserDefaults.standard.set(String(activeDigest.prefix(12)), forKey: "toolroll.canvasSavedTag|" + root)
        }
        canvasHeadCommit = facts.head
        canvasAppSections = facts.app
        let stateKey = facts.git + canvasOriginTag(for: root)
        let baselineKey = facts.baseline
        canvasStateKey = stateKey
        canvasBaselineKey = baselineKey

        if projectChanged || canvasArtboards.isEmpty || captureDigest != nil || reloadTiles || oldDigest != activeDigest {
            hydratingBoardIds.removeAll()
            let rawDiscovered = facts.routes ?? [YouiScreenEntry(route: "/", path: "/")]
            let saved = root.flatMap { UserDefaults.standard.stringArray(forKey: "toolroll.canvasSavedPaths|" + $0) } ?? []
            let routes = resolveDynamicTaskRoutes(store, rawDiscovered)
            let selected = saved.map { path in
                YouiScreenEntry(route: path, path: path, sourceFile: routes.first { $0.path == path }?.sourceFile)
            }
            let discovered = selected + routes.filter { !saved.contains($0.path) }
            discoveredCanvasRoutes = discovered
            let initial = Array(discovered.prefix(max(8, saved.count)))
            canvasArtboards = YouiCanvasStorage.layoutArtboards(
                from: initial,
                projectRoot: root,
                stateKey: stateKey,
                baselineKey: baselineKey,
                columns: initial.count <= 2 ? max(1, initial.count) : 3,
                viewport: canvasViewport,
                originY: store.webOriginY
            )
            canvasPins = facts.pins.map(bindPin)
            for draft in interruptedCanvasDrafts[canvasProject(in: store)] ?? [] where !canvasPins.contains(where: { $0.id == draft.id }) {
                canvasPins.append(bindPin(draft))
            }
        } else {
            updateOptionsReceipts(facts.pins)
        }
        store.layoutCanvasAppArtboards()

        if captureDigest != nil {
            if let canvasServer { await store.captureRunningApp(canvasServer) }
            else { captureApprovedPages(store) }
        }
    }

    private func updateOptionsReceipts(_ saved: [CanvasPin]) {
        for index in canvasPins.indices where canvasPins[index].awaitingOptions {
            if let accepted = saved.first(where: { $0.id == canvasPins[index].id && $0.kind == .options && !$0.isDraft && $0.linkedTaskId != nil }) {
                canvasPins[index] = bindPin(accepted)
            }
        }
    }

    func loadOptionsReceipts() async {
        guard canvasPins.contains(where: \.awaitingOptions), let root = canvasProjectRoot else { return }
        let session = canvasSession
        let saved = await Task.detached { YouiCanvasStorage.loadPins(projectRoot: root) }.value
        guard session == canvasSession else { return }
        updateOptionsReceipts(saved)
    }

    private static let canvasOriginKeyPrefix = "toolroll.canvasOrigin|"

    private func canvasOriginTag(for root: String?) -> String {
        if let root, let tag = UserDefaults.standard.string(forKey: "toolroll.canvasSavedTag|" + root),
           tag.range(of: #"^[0-9a-f]{12}\z"#, options: .regularExpression) != nil { return "-o" + tag }
        guard let root, let origin = UserDefaults.standard.string(forKey: Self.canvasOriginKeyPrefix + root) else { return "-o0" }
        var hash: UInt32 = 2_166_136_261
        for byte in origin.utf8 { hash = (hash ^ UInt32(byte)) &* 16_777_619 }
        return "-o" + String(hash, radix: 16)
    }

    func captureRoot(in store: WorkbenchStore) -> String? {
        guard store.isLocalSession, let root = canvasProjectRoot,
              store.projectsRead?.projects.contains(where: { $0.path == root }) == true else { return nil }
        return root
    }

    func chooseCanvasFiles(_ store: WorkbenchStore) {
        guard let root = captureRoot(in: store) else {
            store.notice = WorkbenchNotice(kind: .refusal, message: "Open a local project to choose HTML files.")
            return
        }
        let panel = NSOpenPanel()
        panel.directoryURL = URL(fileURLWithPath: root)
        panel.allowedContentTypes = [.html]
        panel.allowsMultipleSelection = true
        panel.resolvesAliases = false
        panel.message = "Choose up to 10 self-contained HTML files in this project."
        guard panel.runModal() == .OK, captureRoot(in: store) == root else { return }
        do {
            let target = try CanvasStaticCapture(project: root, files: panel.urls)
            let alert = NSAlert()
            alert.messageText = "Allow static captures?"
            let paths = target.pages.map { "\($0.path)  →  \($0.file)" }.joined(separator: "\n")
            alert.accessoryView = WorkbenchStore.captureDetails(root + "\n" + paths)
            alert.informativeText = """
            Canvas renders these files offline. Project approvers on web and iPhone can capture both sizes (1440 × 900 and 390 × 844) in Chrome on this Mac. Changed files need approval again.

            This replaces any previous capture target.
            """
            alert.addButton(withTitle: "Allow and capture")
            alert.addButton(withTitle: "Cancel")
            guard alert.runModal() == .alertFirstButtonReturn, captureRoot(in: store) == root else { return }
            try target.approve()
            Task { await loadCanvasForCurrentProject(store, captureDigest: target.digest) }
        } catch {
            store.notice = WorkbenchNotice(kind: .refusal, message: error.localizedDescription)
        }
    }

    func revokeCanvasFiles(_ store: WorkbenchStore) {
        guard let root = captureRoot(in: store), let digest = canvasApprovalDigest else { return }
        do {
            try CanvasStaticCapture.revoke(project: root, digest: digest)
            canvasApprovalDigest = nil
        } catch {
            store.notice = WorkbenchNotice(kind: .refusal, message: "Couldn’t remove access. Reopen Canvas and try again.")
        }
        clearCanvasTarget()
    }

    private func clearCanvasTarget() {
        canvasTarget = nil
        canvasServer = nil
        hydratingBoardIds.removeAll()
        for idx in canvasArtboards.indices {
            canvasArtboards[idx].isHydrating = false
            canvasArtboards[idx].isLiveInteractive = false
        }
    }

    func captureApprovedPages(_ store: WorkbenchStore) {
        guard let target = canvasTarget, captureRoot(in: store) == target.project,
              CanvasStaticCapture.load(project: target.project)?.digest == target.digest else {
            clearCanvasTarget()
            store.notice = WorkbenchNotice(kind: .refusal, message: "Choose static HTML files to capture.")
            return
        }
        for idx in canvasArtboards.indices where canvasPage(store, canvasArtboards[idx]) != nil {
            canvasArtboards[idx].cachedStateKey = nil
        }
        pumpHydrationPool(store)
    }

    func canvasPage(_ store: WorkbenchStore, _ board: CanvasArtboard) -> CanvasStaticCapture.Page? {
        guard !board.isAppScreen, let target = canvasTarget, target.project == captureRoot(in: store) else { return nil }
        return target.pages.first { $0.path == board.path && $0.path == board.route }
    }

    func pumpHydrationPool(_ store: WorkbenchStore) {
        guard canvasTarget != nil else { return }
        let maxPool = 2
        while hydratingBoardIds.count < maxPool {
            guard let nextIdx = canvasArtboards.firstIndex(where: {
                canvasPage(store, $0) != nil && !hydratingBoardIds.contains($0.id)
                    && ($0.latestImagePath == nil || $0.cachedStateKey != canvasStateKey)
            }) else { break }
            let id = canvasArtboards[nextIdx].id
            hydratingBoardIds.insert(id)
            canvasArtboards[nextIdx].isHydrating = true
        }
    }

    func arrangeCanvasArtboards(_ store: WorkbenchStore, viewport: CanvasViewportPreset) {
        let viewportChanged = canvasViewport != viewport
        canvasViewport = viewport
        let screens = canvasArtboards.map { YouiScreenEntry(route: $0.route, path: $0.path, sourceFile: $0.sourceFile) }
        let updated = YouiCanvasStorage.layoutArtboards(
            from: screens,
            projectRoot: canvasProjectRoot,
            stateKey: canvasStateKey,
            baselineKey: canvasBaselineKey,
            columns: screens.count <= 2 ? max(1, screens.count) : 3,
            viewport: viewport,
            originY: store.webOriginY
        )
        canvasArtboards = zip(canvasArtboards, updated).map { old, next in
            var merged = next
            if !viewportChanged {
                merged.baselineImagePath = old.baselineImagePath ?? next.baselineImagePath
                merged.latestImagePath = old.latestImagePath ?? next.latestImagePath
                merged.cachedStateKey = old.cachedStateKey ?? next.cachedStateKey
            }
            merged.isLiveInteractive = old.isLiveInteractive
            merged.compareSplit = old.compareSplit
            return merged
        }
        store.layoutCanvasAppArtboards()
        if viewportChanged {
            hydratingBoardIds.removeAll()
            pumpHydrationPool(store)
        }
    }

    func addCanvasArtboard(_ store: WorkbenchStore, route: String, path: String, sourceFile: String? = nil, viewport: CanvasViewportPreset) {
        let count = canvasArtboards.count
        let col = count % 3
        let row = count / 3
        var board = CanvasArtboard(
            route: route,
            path: path,
            sourceFile: sourceFile,
            x: 60 + Double(col) * (viewport.width + 44),
            y: store.webOriginY + Double(row) * (viewport.height + 60),
            width: viewport.width,
            height: viewport.height
        )
        if let root = canvasProjectRoot {
            let cached = YouiCanvasStorage.cachedTilePath(projectRoot: root, stateKey: canvasStateKey, slug: board.slug, viewport: viewport).path
            if FileManager.default.fileExists(atPath: cached) {
                board.latestImagePath = cached
                board.baselineImagePath = cached
                board.cachedStateKey = canvasStateKey
            }
        }
        canvasArtboards.append(board)
        store.layoutCanvasAppArtboards()
        if board.latestImagePath == nil {
            pumpHydrationPool(store)
        }
    }

    func moveCanvasArtboard(id: String, dx: Double, dy: Double) {
        guard let idx = canvasArtboards.firstIndex(where: { $0.id == id }) else { return }
        canvasArtboards[idx].x += dx
        canvasArtboards[idx].y += dy
    }

    func removeCanvasArtboard(id: String) {
        hydratingBoardIds.remove(id)
        canvasArtboards.removeAll { $0.id == id }
    }

    func updateCanvasArtboardPath(_ store: WorkbenchStore, id: String, newPath: String) {
        guard let idx = canvasArtboards.firstIndex(where: { $0.id == id }) else { return }
        let clean = newPath.hasPrefix("/") ? newPath : "/\(newPath)"
        canvasArtboards[idx].path = clean
        canvasArtboards[idx].route = clean
        canvasArtboards[idx].cachedStateKey = nil
        canvasArtboards[idx].latestImagePath = nil
        pumpHydrationPool(store)
    }

    func toggleArtboardLive(_ store: WorkbenchStore, id: String) {
        guard let idx = canvasArtboards.firstIndex(where: { $0.id == id }) else { return }
        guard canvasPage(store, canvasArtboards[idx]) != nil else { return }
        let turningOn = !canvasArtboards[idx].isLiveInteractive
        for i in canvasArtboards.indices {
            canvasArtboards[i].isLiveInteractive = false
        }
        canvasArtboards[idx].isLiveInteractive = turningOn
    }

    func setArtboardCompareSplit(id: String, split: Double) {
        guard let idx = canvasArtboards.firstIndex(where: { $0.id == id }) else { return }
        canvasArtboards[idx].compareSplit = split
    }

    func saveArtboardSnapshot(_ store: WorkbenchStore, boardId: String, digest: String, state: String, viewport: CanvasViewportPreset, pngData: Data?) {
        guard let root = captureRoot(in: store), let idx = canvasArtboards.firstIndex(where: { $0.id == boardId }),
              canvasPage(store, canvasArtboards[idx]) != nil, canvasTarget?.digest == digest,
              state == canvasStateKey, viewport == canvasViewport else { return }
        guard let pngData, CanvasStaticCapture.load(project: root)?.digest == digest else {
            clearCanvasTarget()
            store.notice = WorkbenchNotice(kind: .refusal, message: "Capture stopped. Check the selected HTML files.")
            return
        }
        let slug = canvasArtboards[idx].slug
        guard let saved = YouiCanvasStorage.saveTilePNG(
            pngData,
            projectRoot: root,
            stateKey: canvasStateKey,
            baselineKey: canvasBaselineKey,
            slug: slug,
            viewport: canvasViewport
        ) else {
            clearCanvasTarget()
            store.notice = WorkbenchNotice(kind: .refusal, message: "Couldn’t save this screen. Check available disk space and try again.")
            return
        }
        canvasArtboards[idx].baselineImagePath = saved.baseline
        canvasArtboards[idx].latestImagePath = saved.latest
        canvasArtboards[idx].cachedStateKey = canvasStateKey
        canvasArtboards[idx].isHydrating = false
        hydratingBoardIds.remove(boardId)
        pumpHydrationPool(store)
    }

    @discardableResult
    func setArtboardBaselineCheckpoint(boardId: String) -> Bool {
        guard let root = canvasProjectRoot else { return false }
        if let idx = canvasArtboards.firstIndex(where: { $0.id == boardId }),
           let latest = canvasArtboards[idx].latestImagePath {
            if let savedPath = YouiCanvasStorage.saveBaselineCheckpoint(
                fromImagePath: latest,
                projectRoot: root,
                slug: canvasArtboards[idx].slug,
                viewport: canvasViewport
            ) {
                canvasArtboards[idx].baselineImagePath = savedPath
                return true
            }
            return false
        }
        if let idx = canvasAppArtboards.firstIndex(where: { $0.id == boardId }),
           let latest = canvasAppArtboards[idx].latestImagePath,
           let appearance = canvasAppArtboards[idx].appearance {
            let screen = canvasAppArtboards[idx].route.split(separator: "/").last.map(String.init) ?? canvasAppArtboards[idx].slug
            if let savedPath = AppSurfaceStorage.saveBaselineCheckpoint(
                fromImagePath: latest,
                projectRoot: root,
                surface: canvasAppArtboards[idx].surface,
                screen: screen,
                appearance: appearance
            ) {
                canvasAppArtboards[idx].baselineImagePath = savedPath
                return true
            }
        }
        return false
    }

    func refreshLinks(_ store: WorkbenchStore, row: WorkRow) async {
        guard let project = row.project, let root = store.localFolderPath(for: project) else { return }
        let session = store.pageSessionID
        let read = UUID()
        pinRead = read
        let next = await CanvasPinIndex.read(root: root, previous: indexes[root])
        guard !Task.isCancelled, pinRead == read, session == store.pageSessionID,
              store.selectedRow?.id == row.id, store.localFolderPath(for: project) == root else { return }
        if indexes[root]?.revision != next?.revision { indexes[root] = next }
        guard let pin = linkedCanvasPins(store, forTaskId: row.id, projectName: project).first else { return }
        let board = await Self.readBoard(root: root, pin: pin, canvasViewport: canvasViewport, origin: canvasOriginTag(for: root))
        guard !Task.isCancelled, pinRead == read, session == store.pageSessionID,
              store.selectedRow?.id == row.id, store.localFolderPath(for: project) == root else { return }
        linkedBoards[root, default: [:]][pin.id] = board
    }

    func linkedCanvasPins(_ store: WorkbenchStore, forTaskId taskId: String, projectName: String?) -> [CanvasPin] {
        guard let projectName, !projectName.isEmpty else { return [] }
        if let row = taskRowForCanvas(store, taskId), row.project != projectName { return [] }
        let root = store.localFolderPath(for: projectName)
        if canvasProjectName == projectName && canvasProjectRoot == root {
            let cached = canvasPins.filter { !$0.isDraft && $0.linkedTaskId == taskId }
            if !cached.isEmpty { return cached }
        }
        guard let root else { return [] }
        return indexes[root]?.byTask[taskId] ?? []
    }

    func linkedCanvasArtboard(_ store: WorkbenchStore, for pin: CanvasPin, projectName: String?) -> CanvasArtboard? {
        guard let projectName, let root = store.localFolderPath(for: projectName), pin.projectRoot == root else { return nil }
        if canvasProjectName == projectName && canvasProjectRoot == root {
            let boards = pin.isAppPin ? canvasAppArtboards : canvasArtboards
            if let board = boards.first(where: { pin.shows(on: $0, viewport: canvasViewport) }) { return board }
        }
        guard let board = linkedBoards[root]?[pin.id], pin.shows(on: board, viewport: canvasViewport) else { return nil }
        return board
    }

    @concurrent
    private static func readBoard(root: String, pin: CanvasPin, canvasViewport: CanvasViewportPreset, origin: String) async -> CanvasArtboard? {
        if pin.isAppPin, let surfaceId = pin.surface, let appearance = pin.appearance {
            let screen = pin.artboardPath.split(separator: "/").last.map(String.init) ?? pin.artboardRoute
            let baseline = AppSurfaceStorage.baselineCheckpointPath(projectRoot: root, surface: surfaceId, screen: screen, appearance: appearance).path
            if let manifest = AppSurfaceStorage.loadManifest(projectRoot: root),
               let surface = manifest.surfaces.first(where: { $0.id == surfaceId }) {
                let key = AppSurfaceStorage.surfaceStateKey(projectRoot: root, pathspecs: AppSurfaceStorage.pathspecs(including: surface.paths))
                let captures = AppSurfaceStorage.latestCaptures(projectRoot: root, surface: surfaceId, stateKey: key)
                let latest = captures?.imagePath(screen: screen, appearance: appearance)
                let resolvedBase = FileManager.default.fileExists(atPath: baseline) ? baseline : latest
                if latest != nil || resolvedBase != nil {
                    var board = CanvasArtboard(
                        id: "\(pin.artboardPath)#\(appearance)",
                        route: pin.artboardRoute,
                        path: pin.artboardPath,
                        x: 0,
                        y: 0,
                        baselineImagePath: resolvedBase,
                        latestImagePath: latest
                    )
                    board.surface = surfaceId
                    board.appearance = appearance
                    return pin.shows(on: board, viewport: canvasViewport) ? board : nil
                }
            }
        } else if !pin.isAppPin, let viewport = CanvasViewportPreset.allCases.first(where: { $0.rawValue.lowercased() == pin.viewport }) {
            var stub = CanvasArtboard(route: pin.artboardRoute, path: pin.artboardPath, x: 0, y: 0)
            let stateKey = YouiCanvasStorage.gitStateKey(projectRoot: root) + origin
            let baselineKey = YouiCanvasStorage.mainBranchKey(projectRoot: root)
            let latest = YouiCanvasStorage.cachedTilePath(projectRoot: root, stateKey: stateKey, slug: stub.slug, viewport: viewport).path
            let checkpoint = YouiCanvasStorage.baselineCheckpointPath(projectRoot: root, slug: stub.slug, viewport: viewport).path
            let base = YouiCanvasStorage.cachedTilePath(projectRoot: root, stateKey: baselineKey, slug: stub.slug, viewport: viewport).path
            if FileManager.default.fileExists(atPath: latest) {
                stub.latestImagePath = latest
            }
            if FileManager.default.fileExists(atPath: checkpoint) {
                stub.baselineImagePath = checkpoint
            } else if FileManager.default.fileExists(atPath: base) {
                stub.baselineImagePath = base
            } else {
                stub.baselineImagePath = stub.latestImagePath
            }
            if stub.latestImagePath != nil || stub.baselineImagePath != nil {
                return pin.shows(on: stub, viewport: viewport) ? stub : nil
            }
        }
        return nil
    }

    func resolvedPinScreenshotPath(_ store: WorkbenchStore, _ pin: CanvasPin, projectName: String?) -> String? {
        guard let rel = pin.screenshotPath, !rel.isEmpty, let projectName,
              let root = store.localFolderPath(for: projectName), pin.projectRoot == root else { return nil }
        let folder = URL(fileURLWithPath: root).resolvingSymlinksInPath()
        let full = URL(fileURLWithPath: rel, relativeTo: folder).resolvingSymlinksInPath().path
        guard full.hasPrefix(folder.path + "/") else { return nil }
        return FileManager.default.fileExists(atPath: full) ? full : nil
    }

    private func resolveDynamicTaskRoutes(_ store: WorkbenchStore, _ entries: [YouiScreenEntry]) -> [YouiScreenEntry] {
        let rows = store.workRowsResponse.rows
        guard !rows.isEmpty else { return entries }
        let knownIds = Set(rows.map(\.id))
        return entries.map { entry in
            guard entry.path.hasPrefix("/t/") else { return entry }
            let slugPart = String(entry.path.dropFirst(3)).split(separator: "/").first.map(String.init) ?? ""
            if knownIds.contains(slugPart) { return entry }
            let lower = entry.route.lowercased()
            let matched: WorkRow?
            if lower.contains("decision") || lower.contains("needs") {
                matched = rows.first(where: { $0.status == .needs }) ?? rows.first
            } else if lower.contains("running") {
                matched = rows.first(where: { $0.status == .running }) ?? rows.first
            } else if lower.contains("done") || lower.contains("finished") {
                matched = rows.first(where: { $0.status == .finished }) ?? rows.first
            } else if lower.contains("failed") {
                matched = rows.first(where: { $0.status == .failed }) ?? rows.first
            } else {
                matched = rows.first
            }
            guard let task = matched else { return entry }
            return YouiScreenEntry(route: entry.route, path: "/t/\(task.id)", sourceFile: entry.sourceFile)
        }
    }

    fileprivate struct CanvasProject: Hashable {
        let workspace: String
        let account: String
        let name: String
        let root: String?
    }

    private func canvasProject(in store: WorkbenchStore) -> CanvasProject {
        CanvasProject(workspace: store.localDatabasePath ?? store.activeProfile.workspaceId ?? store.activeProfile.origin,
                      account: store.activeProfile.account, name: canvasProjectName, root: canvasProjectRoot)
    }

    struct CanvasDraft {
        fileprivate let project: CanvasProject
        fileprivate let pin: CanvasPin
        fileprivate let screenshot: Data?
    }

    func createCanvasPin(
        _ store: WorkbenchStore,
        session: UUID,
        route: String,
        path: String,
        xFrac: Double,
        yFrac: Double,
        kind: CanvasPinKind,
        body: String,
        elementName: String? = nil,
        elementSelector: String? = nil,
        elementFile: String? = nil,
        elementLine: Int? = nil,
        screenshotPNG: Data? = nil,
        appBoardId: String? = nil,
        fileImmediately: Bool,
        planFirst: Bool = true
    ) async {
        guard let draft = prepareCanvasPin(store, session: session, route: route, path: path, xFrac: xFrac, yFrac: yFrac,
                                           kind: kind, body: body, elementName: elementName, elementSelector: elementSelector,
                                           elementFile: elementFile, elementLine: elementLine, appBoardId: appBoardId) else { return }
        await saveCanvasPin(store, draft, screenshotPNG: screenshotPNG, fileImmediately: fileImmediately, planFirst: planFirst)
    }

    func prepareCanvasPin(
        _ store: WorkbenchStore,
        session: UUID, route: String, path: String, xFrac: Double, yFrac: Double, kind: CanvasPinKind, body: String,
        elementName: String? = nil, elementSelector: String? = nil, elementFile: String? = nil,
        elementLine: Int? = nil, appBoardId: String? = nil
    ) -> CanvasDraft? {
        guard session == canvasSession, canvasIsCurrent(in: store) else {
            store.notice = WorkbenchNotice(kind: .refusal, message: "The project changed. Reopen the original screen to add this pin.")
            return nil
        }
        if CanvasNote.tooLong(body) {
            store.notice = WorkbenchNotice(kind: .refusal, message: CanvasNote.overLimit)
            return nil
        }
        let appBoard = appBoardId.flatMap { id in canvasAppArtboards.first(where: { $0.id == id }) }
        let appSection = appBoard.flatMap { board in canvasAppSections.first(where: { $0.id == board.surface }) }
        let fallbackFile = elementFile ?? canvasArtboards.first(where: { $0.path == path })?.sourceFile ?? appBoard?.sourceFile
        let pin = bindPin(CanvasPin(
            artboardRoute: route,
            artboardPath: path,
            xFrac: xFrac,
            yFrac: yFrac,
            kind: kind,
            body: body,
            author: CanvasPin.authorName(account: store.activeProfile.account.isEmpty ? store.presence.me : store.activeProfile.account),
            authorKind: "person",
            elementName: elementName,
            elementSelector: elementSelector,
            elementFile: fallbackFile,
            elementLine: elementLine,
            isDraft: true,
            surface: appBoard?.surface,
            appearance: appBoard?.appearance,
            device: appSection?.surface.device,
            captureStateKey: appBoard?.cachedStateKey,
            viewport: appBoard == nil ? canvasViewport.rawValue.lowercased() : nil,
            captureKey: appBoard?.captureKey
        ))
        return CanvasDraft(project: canvasProject(in: store), pin: pin, screenshot: appBoard.flatMap { store.appCaptureImage($0) })
    }

    func saveCanvasPin(_ store: WorkbenchStore, _ draft: CanvasDraft, screenshotPNG: Data? = nil, requiresScreenshot: Bool = false,
                       fileImmediately: Bool, planFirst: Bool = true, onSaved: () -> Void = {}) async {
        var pin = draft.pin
        let project = draft.project
        let current = canvasProject(in: store)
        guard pin.canvasSession == canvasSession, canvasIsCurrent(in: store), project == current else {
            let sameAccount = project.workspace == current.workspace && project.account == current.account
            let saved = project.root.map { root in
                sameAccount && store.resolveLocalProjectRoot(for: project.name) == root
                    && YouiCanvasStorage.writeYouiRequest(projectRoot: root, projectName: project.name, pin: pin) != nil
            } ?? false
            if !saved { interruptedCanvasDrafts[project, default: []].append(pin) }
            if project == current && canvasIsCurrent(in: store) { canvasPins.append(bindPin(pin)) }
            let original = sameAccount ? project.name : "the original workspace"
            let message = saved
                ? "Project changed. Your feedback is an unsent draft in \(original)."
                : "Feedback wasn’t sent. Return to \(original) before quitting to recover your draft."
            canvasDraftProblem = message
            store.notice = WorkbenchNotice(kind: .refusal, message: message)
            return
        }
        let png = screenshotPNG ?? draft.screenshot
        if requiresScreenshot || png != nil {
            guard let png, let root = project.root,
                  let path = YouiCanvasStorage.savePinScreenshot(png, projectRoot: root, pinId: pin.id) else {
                store.notice = WorkbenchNotice(kind: .refusal, message: "Couldn’t save the screenshot. Try again.")
                return
            }
            pin.screenshotPath = path
        }
        if let root = project.root,
           YouiCanvasStorage.writeYouiRequest(projectRoot: root, projectName: project.name, pin: pin) == nil {
            store.notice = WorkbenchNotice(kind: .refusal, message: "Couldn’t save the draft. Try again.")
            return
        }
        canvasPins.append(pin)
        canvasDraftProblem = nil
        onSaved()
        if fileImmediately {
            await submitPins(store, [pin], grouping: .perPin, planFirst: planFirst, from: store.sender)
        } else {
            store.notice = WorkbenchNotice(kind: .info, message: "Draft saved on \(pin.artboardRoute).")
        }
    }

    func deleteCanvasPin(_ store: WorkbenchStore, id: String) {
        guard !filingCanvasPins else { return }
        canvasDraftProblem = nil
        interruptedCanvasDrafts[canvasProject(in: store)]?.removeAll { $0.id == id }
        canvasPins.removeAll { $0.id == id }
    }

    func submitDraftPins(_ store: WorkbenchStore, grouping: PinBatchGrouping) async {
        let drafts = draftCanvasPins(in: store)
        guard !drafts.isEmpty else { return }
        await submitPins(store, drafts, grouping: grouping, from: store.sender)
    }

    private struct CanvasFiling: Codable {
        let feedbackDigest: Data
        let title: String
        let body: String
        let planFirst: Bool
    }

    private func pendingCanvasFiling(_ store: WorkbenchStore, project: String, batch: [CanvasPin], label: String,
                                     surfaces: [AppSurface], planFirst: Bool) throws -> (CanvasFiling, URL) {
        let scope = [canvasProject(in: store).workspace, store.activeProfile.account, canvasProjectRoot ?? "", project].joined(separator: "\0")
        let name = CanvasPinTaskText.filingKey(project: scope, batch: batch)
        let notes = batch.sorted { $0.id < $1.id }.map { [$0.id, $0.artboardRoute, $0.artboardPath, $0.body] }
        let digest = Data(SHA256.hash(data: try JSONEncoder().encode(notes)))
        let file = filingDirectory.appendingPathComponent(name + ".json")
        if FileManager.default.fileExists(atPath: file.path) {
            let filing = try JSONDecoder().decode(CanvasFiling.self, from: Data(contentsOf: file))
            guard filing.feedbackDigest == digest else {
                throw ToolrollClientError.refused("The feedback changed. Review it and create a new pin.")
            }
            return (filing, file)
        }
        let filing = CanvasFiling(feedbackDigest: digest, title: CanvasPinTaskText.title(label: label, batch: batch, surfaces: surfaces),
                                  body: CanvasPinTaskText.body(batch: batch, surfaces: surfaces), planFirst: planFirst)
        try FileManager.default.createDirectory(at: filingDirectory, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
        try JSONEncoder().encode(filing).write(to: file, options: .withoutOverwriting)
        return (filing, file)
    }

    func submitPins(_ store: WorkbenchStore, _ pins: [CanvasPin], grouping: PinBatchGrouping, planFirst: Bool = true, from sender: Sender) async {
        guard store.still(sender) != nil, !filingCanvasPins, canvasIsCurrent(in: store), !canvasProjectName.isEmpty else { return }
        let session = canvasSession
        guard pins.allSatisfy({ $0.canvasSession == session && $0.projectRoot == canvasProjectRoot && canvasPins.contains($0) }) else { return }
        let pending = canvasPins.filter { $0.canSubmit && pins.contains($0) }
        guard !pending.isEmpty else { return }
        canvasDraftProblem = nil
        filingCanvasPins = true
        defer { if canvasSession == session { filingCanvasPins = false } }
        let root = canvasProjectRoot
        let name = canvasProjectName
        let project = store.isLocalSession ? root ?? name : name
        let surfaces = canvasAppSections.map(\.surface)

        let owner = canvasProject(in: store)
        let optionPins = pending.filter { $0.kind == .options }
        for var pin in optionPins {
            pin.optionsRequested = true
            guard let root, YouiCanvasStorage.writeYouiRequest(projectRoot: root, projectName: name, pin: pin) != nil else {
                store.notice = WorkbenchNotice(kind: .refusal, message: "Couldn’t send the options request. The pin is still a draft.")
                return
            }
            interruptedCanvasDrafts[owner]?.removeAll { $0.id == pin.id }
            if let i = canvasPins.firstIndex(where: { $0.id == pin.id }) { canvasPins[i] = pin }
        }
        if !optionPins.isEmpty {
            store.notice = WorkbenchNotice(kind: .info, message: optionPins.count == 1
                ? "Options requested. Waiting for a task."
                : "\(optionPins.count) options requests sent. Waiting for tasks.")
        }
        let changePins = pending.filter { $0.kind != .options }

        let groups: [(String, [CanvasPin])]
        switch grouping {
        case .perScreen:
            let byScreen = Dictionary(grouping: changePins, by: CanvasPinTaskText.screenLabel)
            groups = byScreen.keys.sorted().map { ($0, byScreen[$0] ?? []) }
        case .singleTask:
            groups = [("UI Review (\(changePins.count) pins)", changePins)]
        case .perPin:
            groups = changePins.map { (CanvasPinTaskText.screenLabel($0), [$0]) }
        }

        for (label, batch) in groups where !batch.isEmpty {
            guard canvasSession == session, canvasIsCurrent(in: store) else { return }
            let (filing, file): (CanvasFiling, URL)
            do {
                (filing, file) = try pendingCanvasFiling(store, project: project, batch: batch, label: label,
                                                        surfaces: surfaces, planFirst: planFirst)
            } catch {
                let message = (error as? ToolrollClientError)?.errorDescription ?? "Couldn’t save or read the task details. Check your disk and try again."
                canvasDraftProblem = message
                store.notice = WorkbenchNotice(kind: .refusal, message: message)
                return
            }
            let key = CanvasPinTaskText.filingKey(project: project, batch: batch)
            guard let taskId = await store.createTask(title: filing.title, project: project, body: filing.body,
                                                      planFirst: filing.planFirst, canvasKey: key, from: sender) else { return }

            var saved = true
            for var pin in batch {
                interruptedCanvasDrafts[owner]?.removeAll { $0.id == pin.id }
                pin.isDraft = false
                pin.linkedTaskId = taskId
                if let root, YouiCanvasStorage.writeYouiRequest(projectRoot: root, projectName: name, pin: pin) == nil {
                    saved = false
                }
                if canvasSession == session, let i = canvasPins.firstIndex(where: { $0.id == pin.id }) {
                    canvasPins[i] = pin
                }
            }
            if !saved {
                store.notice = WorkbenchNotice(kind: .refusal, message: "Task \(taskId) was created, but its pin link couldn’t be saved.")
                return
            }
            try? FileManager.default.removeItem(at: file)
            guard canvasSession == session, canvasIsCurrent(in: store) else { return }
            for board in canvasArtboards where batch.contains(where: { $0.shows(on: board, viewport: canvasViewport) }) {
                setArtboardBaselineCheckpoint(boardId: board.id)
            }
        }
    }

    func refreshLinkedBoards(_ store: WorkbenchStore, for row: WorkRow) async {
        guard row.project == canvasProjectName, row.status == .finished || row.status == .needs else { return }
        let linkedPaths = Set(canvasPins.filter { $0.linkedTaskId == row.id }.map(\.artboardPath))
        var invalidated = false
        for i in canvasArtboards.indices where linkedPaths.contains(canvasArtboards[i].path) {
            canvasArtboards[i].cachedStateKey = nil
            invalidated = true
        }
        if invalidated { await loadCanvasForCurrentProject(store) }
    }

    private func taskRowForCanvas(_ store: WorkbenchStore, _ id: String) -> WorkRow? {
        store.workRowsResponse.rows.first { $0.id == id } ?? store.archivedRows.first { $0.id == id }
    }

    func canvasTask(_ store: WorkbenchStore, for pin: CanvasPin) -> WorkRow? {
        guard !pin.isDraft, pin.canvasSession == canvasSession, let id = pin.linkedTaskId,
              let row = taskRowForCanvas(store, id), row.project == canvasProjectName else { return nil }
        return row
    }

    func canvasPinLabel(_ store: WorkbenchStore, _ pin: CanvasPin) -> String? {
        if pin.awaitingOptions { return "Waiting for task" }
        if pin.isDraft { return "Draft" }
        if pin.linkedTaskId == nil { return "Open" }
        return canvasTask(store, for: pin) == nil ? "Task unavailable" : nil
    }

    func statusTone(_ store: WorkbenchStore, forPin pin: CanvasPin) -> TaskStatusTone {
        canvasTask(store, for: pin)?.status ?? .queued
    }
}

extension WorkbenchStore {
    public var canvasTarget: CanvasStaticCapture? { canvas.canvasTarget }
    var canvasServer: CanvasServerCapture? { canvas.canvasServer }
    var canvasServerProgress: String? {
        get { canvas.canvasServerProgress }
        set { canvas.canvasServerProgress = newValue }
    }
    var canvasApprovalDigest: String? { canvas.canvasApprovalDigest }
    public var canvasArtboards: [CanvasArtboard] { canvas.canvasArtboards }
    public var discoveredCanvasRoutes: [YouiScreenEntry] { canvas.discoveredCanvasRoutes }
    public var canvasSession: UUID { canvas.canvasSession }
    public var canvasPins: [CanvasPin] { canvas.canvasPins }
    public var filingCanvasPins: Bool { canvas.filingCanvasPins }
    var canvasDraftProblem: String? {
        get { canvas.canvasDraftProblem }
        set { canvas.canvasDraftProblem = newValue }
    }
    public var canvasProjectName: String { canvas.canvasProjectName }
    public var canvasProjectRoot: String? { canvas.canvasProjectRoot }
    public var canvasStateKey: String { canvas.canvasStateKey }
    public var canvasBaselineKey: String { canvas.canvasBaselineKey }
    public var canvasViewport: CanvasViewportPreset { canvas.canvasViewport }
    public var hydratingBoardIds: Set<String> { canvas.hydratingBoardIds }
    public internal(set) var canvasAppSections: [CanvasAppSection] {
        get { canvas.canvasAppSections }
        set { canvas.canvasAppSections = newValue }
    }
    public internal(set) var canvasAppArtboards: [CanvasArtboard] {
        get { canvas.canvasAppArtboards }
        set { canvas.canvasAppArtboards = newValue }
    }
    public internal(set) var canvasAppCaptureRuns: [String: AppCaptureRunState] {
        get { canvas.canvasAppCaptureRuns }
        set { canvas.canvasAppCaptureRuns = newValue }
    }
    public internal(set) var canvasHeadCommit: String {
        get { canvas.canvasHeadCommit }
        set { canvas.canvasHeadCommit = newValue }
    }
    public internal(set) var canvasCaptureConfirmation: CanvasAppTarget? {
        get { canvas.canvasCaptureConfirmation }
        set { canvas.canvasCaptureConfirmation = newValue }
    }

    typealias CanvasDraft = MacCanvasStore.CanvasDraft

    public var draftCanvasPins: [CanvasPin] { canvas.draftCanvasPins(in: self) }
    public var remainingDiscoveredRoutes: [YouiScreenEntry] { canvas.remainingDiscoveredRoutes }
    var captureRoot: String? { canvas.captureRoot(in: self) }

    public func loadCanvasForCurrentProject(captureDigest: String? = nil, reloadTiles: Bool = false) async {
        await canvas.loadCanvasForCurrentProject(self, captureDigest: captureDigest, reloadTiles: reloadTiles)
    }

    func chooseCanvasFiles() { canvas.chooseCanvasFiles(self) }
    func revokeCanvasFiles() { canvas.revokeCanvasFiles(self) }
    func captureApprovedPages() { canvas.captureApprovedPages(self) }
    func canvasPage(_ board: CanvasArtboard) -> CanvasStaticCapture.Page? { canvas.canvasPage(self, board) }
    public func pumpHydrationPool() { canvas.pumpHydrationPool(self) }
    public func arrangeCanvasArtboards(viewport: CanvasViewportPreset) {
        canvas.arrangeCanvasArtboards(self, viewport: viewport)
    }

    public func addCanvasArtboard(route: String, path: String, sourceFile: String? = nil, viewport: CanvasViewportPreset) {
        canvas.addCanvasArtboard(self, route: route, path: path, sourceFile: sourceFile, viewport: viewport)
    }

    public func moveCanvasArtboard(id: String, dx: Double, dy: Double) {
        canvas.moveCanvasArtboard(id: id, dx: dx, dy: dy)
    }

    public func removeCanvasArtboard(id: String) { canvas.removeCanvasArtboard(id: id) }
    public func updateCanvasArtboardPath(id: String, newPath: String) {
        canvas.updateCanvasArtboardPath(self, id: id, newPath: newPath)
    }

    public func toggleArtboardLive(id: String) { canvas.toggleArtboardLive(self, id: id) }
    public func setArtboardCompareSplit(id: String, split: Double) {
        canvas.setArtboardCompareSplit(id: id, split: split)
    }

    func saveArtboardSnapshot(boardId: String, digest: String, state: String, viewport: CanvasViewportPreset, pngData: Data?) {
        canvas.saveArtboardSnapshot(self, boardId: boardId, digest: digest, state: state, viewport: viewport, pngData: pngData)
    }

    @discardableResult
    public func setArtboardBaselineCheckpoint(boardId: String) -> Bool {
        canvas.setArtboardBaselineCheckpoint(boardId: boardId)
    }

    public func linkedCanvasPins(forTaskId taskId: String, projectName: String?) -> [CanvasPin] {
        canvas.linkedCanvasPins(self, forTaskId: taskId, projectName: projectName)
    }

    public func linkedCanvasArtboard(for pin: CanvasPin, projectName: String?) -> CanvasArtboard? {
        canvas.linkedCanvasArtboard(self, for: pin, projectName: projectName)
    }

    public func resolvedPinScreenshotPath(_ pin: CanvasPin, projectName: String?) -> String? {
        canvas.resolvedPinScreenshotPath(self, pin, projectName: projectName)
    }

    public func createCanvasPin(
        session: UUID,
        route: String,
        path: String,
        xFrac: Double,
        yFrac: Double,
        kind: CanvasPinKind,
        body: String,
        elementName: String? = nil,
        elementSelector: String? = nil,
        elementFile: String? = nil,
        elementLine: Int? = nil,
        screenshotPNG: Data? = nil,
        appBoardId: String? = nil,
        fileImmediately: Bool,
        planFirst: Bool = true
    ) async {
        await canvas.createCanvasPin(self, session: session, route: route, path: path, xFrac: xFrac, yFrac: yFrac, kind: kind, body: body,
                                elementName: elementName, elementSelector: elementSelector, elementFile: elementFile,
                                elementLine: elementLine, screenshotPNG: screenshotPNG, appBoardId: appBoardId,
                                fileImmediately: fileImmediately, planFirst: planFirst)
    }

    func prepareCanvasPin(
        session: UUID, route: String, path: String, xFrac: Double, yFrac: Double, kind: CanvasPinKind, body: String,
        elementName: String? = nil, elementSelector: String? = nil, elementFile: String? = nil,
        elementLine: Int? = nil, appBoardId: String? = nil
    ) -> CanvasDraft? {
        canvas.prepareCanvasPin(self, session: session, route: route, path: path, xFrac: xFrac, yFrac: yFrac, kind: kind, body: body,
                                elementName: elementName, elementSelector: elementSelector, elementFile: elementFile,
                                elementLine: elementLine, appBoardId: appBoardId)
    }

    func saveCanvasPin(_ draft: CanvasDraft, screenshotPNG: Data? = nil, requiresScreenshot: Bool = false,
                       fileImmediately: Bool, planFirst: Bool = true, onSaved: () -> Void = {}) async {
        await canvas.saveCanvasPin(self, draft, screenshotPNG: screenshotPNG, requiresScreenshot: requiresScreenshot,
                                   fileImmediately: fileImmediately, planFirst: planFirst, onSaved: onSaved)
    }

    public func deleteCanvasPin(id: String) { canvas.deleteCanvasPin(self, id: id) }
    public func submitDraftPins(grouping: PinBatchGrouping) async {
        await canvas.submitDraftPins(self, grouping: grouping)
    }

    func submitPins(_ pins: [CanvasPin], grouping: PinBatchGrouping, planFirst: Bool = true, from sender: Sender) async {
        await canvas.submitPins(self, pins, grouping: grouping, planFirst: planFirst, from: sender)
    }

    func canvasTask(for pin: CanvasPin) -> WorkRow? { canvas.canvasTask(self, for: pin) }
    func canvasPinLabel(_ pin: CanvasPin) -> String? { canvas.canvasPinLabel(self, pin) }
    public func statusTone(forPin pin: CanvasPin) -> TaskStatusTone { canvas.statusTone(self, forPin: pin) }
}
