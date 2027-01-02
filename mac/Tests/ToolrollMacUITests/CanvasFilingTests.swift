import AppKit
import Foundation
import Testing
import struct ToolrollShared.CanvasPageDraft
import struct ToolrollShared.CanvasPageDetail
import struct ToolrollShared.PageBlock
import struct ToolrollShared.PageBlocksReply
import class ToolrollShared.PageBlockReader
@testable import ToolrollApp
@testable import ToolrollCore

@Test("Page drafts and History survive renewal and end together on account changes or refusal")
@MainActor
func canvasPageRenewal() throws {
    let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    defer { try? FileManager.default.removeItem(at: root) }
    let folder = root.appendingPathComponent("drafts")
    let store = WorkbenchStore(profileStore: ProfileStore(fileURL: root.appendingPathComponent("profiles.json")),
                               pageDraftDirectory: folder)
    let draft = CanvasPageDraft(edit: .init(project: "shop", owner: "one", slug: "notes",
                                          title: "Summary", body: "Private", expectedDigest: "base"), earlier: "Earlier draft")
    func login(_ account: String, _ database: String, _ cookie: String) {
        store.adoptRenewedSession(.init(origin: "http://127.0.0.1:4180", account: account, cookieHeader: "session=" + cookie,
            csrf: "csrf", key: "key", epoch: UUID().uuidString, databasePath: root.appendingPathComponent(database).path))
    }
    login("alex", "first.db", UUID().uuidString)
    let original = try #require(store.pageDrafts)
    let history = store.pageSessionID
    try original.save(draft)
    let renewed = UUID().uuidString
    login("alex", "first.db", renewed)
    #expect(store.pageDrafts === original)
    #expect(store.pageSessionID == history)
    #expect(store.localSessionCookie?.value == renewed)
    #expect(store.pageDrafts?.load(owner: "one", project: "shop", slug: "notes") == draft)
    store.pageReturnPosition = ("notes", 175)
    login("sam", "first.db", renewed)
    #expect(store.pageReturnPosition == nil)
    #expect(store.pageSessionID != history)
    let changedHistory = store.pageSessionID
    let changed = try #require(store.pageDrafts)
    #expect(changed !== original)
    #expect(throws: CancellationError.self) { try original.save(draft) }
    #expect(try FileManager.default.contentsOfDirectory(atPath: folder.path).isEmpty)
    try changed.save(draft)
    login("sam", "second.db", renewed)
    #expect(store.pageSessionID != changedHistory)
    let other = try #require(store.pageDrafts)
    #expect(other !== changed)
    #expect(try FileManager.default.contentsOfDirectory(atPath: folder.path).isEmpty)
    try other.save(draft)
    let beforeRefusal = store.pageSessionID
    #expect(throws: CancellationError.self) {
        try CanvasPagePane.handlePageRefusal(.unauthenticated, cookie: "old", store: store)
    }
    try CanvasPagePane.handlePageRefusal(.httpStatus(404, ""), cookie: renewed, store: store)
    #expect(store.pageDrafts === other)
    try CanvasPagePane.handlePageRefusal(.unauthenticated, cookie: renewed, store: store)
    #expect(store.pageSessionID != beforeRefusal)
    #expect(store.pageDrafts == nil)
    #expect(try FileManager.default.contentsOfDirectory(atPath: folder.path).isEmpty)
    login("sam", "second.db", renewed)
    #expect(store.pageDrafts !== other)

    let profiles = ProfileStore(fileURL: root.appendingPathComponent("remote.json"))
    try profiles.save(profile: .init(name: "studio", origin: "https://studio.invalid", account: "reader", token: UUID().uuidString))
    let remote = WorkbenchStore(profileStore: profiles, pageDraftDirectory: root.appendingPathComponent("remote"))
    try #require(remote.pageDrafts != nil)
    let tokenHistory = remote.pageSessionID
    remote.resetPageDrafts()
    #expect(remote.pageSessionID != tokenHistory)
}

@Test("A disconnected Mac keeps an immediate pin as the same draft through retries")
@MainActor
func canvasFilingRetry() async throws {
    let profiles = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    let store = WorkbenchStore(profileStore: ProfileStore(fileURL: profiles))
    await store.createCanvasPin(session: store.canvasSession, route: "/work", path: "/work", xFrac: 0.3, yFrac: 0.7,
                                kind: .change, body: "Move the status below the title.", fileImmediately: true)
    let original = try #require(store.canvasPins.first)
    #expect(store.draftCanvasPins == [original])
    let identity = CanvasPinTaskText.filingKey(project: nil, batch: [original])
    await store.submitDraftPins(grouping: .perPin)
    #expect(CanvasPinTaskText.filingKey(project: nil, batch: store.draftCanvasPins) == identity)
    #expect(store.draftCanvasPins == [original])
    #expect(store.canvasPins.count == 1)
    #expect(store.canvasPins.first?.linkedTaskId == nil)
}

@MainActor
private func canvasStore(_ root: URL) throws -> WorkbenchStore {
    let store = WorkbenchStore(profileStore: ProfileStore(fileURL: root.appendingPathComponent("profiles.json")))
    store.projectsRead = .init(canAdd: false, projects: try ["Alpha", "Beta"].map { name in
        let directory = root.appendingPathComponent(name)
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        return .init(name: name, path: directory.path)
    })
    store.selectedProject = "Alpha"
    return store
}

@Test("Switching projects retires previous drafts even when the next project reuses a pin ID")
@MainActor
func canvasProjectSwitch() async throws {
    let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    defer { try? FileManager.default.removeItem(at: root) }
    let store = try canvasStore(root)
    await store.loadCanvasForCurrentProject()
    await store.createCanvasPin(session: store.canvasSession, route: "/", path: "/", xFrac: 0.3, yFrac: 0.7, kind: .options,
                                body: "Try a narrower sidebar.", fileImmediately: false)
    let previous = try #require(store.draftCanvasPins.first)
    let other = try #require(YouiCanvasStorage.loadPins(projectRoot: root.appendingPathComponent("Alpha").path).first)
    _ = try #require(YouiCanvasStorage.writeYouiRequest(projectRoot: root.appendingPathComponent("Beta").path,
                                                    projectName: "Beta", pin: other))
    store.selectedProject = "Beta"
    #expect(store.draftCanvasPins.isEmpty)
    await store.loadCanvasForCurrentProject()
    await store.createCanvasPin(session: try #require(previous.canvasSession), route: "/", path: "/", xFrac: 0.4,
                                yFrac: 0.3, kind: .change, body: "Late snapshot", fileImmediately: false)
    #expect(store.canvasPins.count == 1)
    await store.submitPins([previous], grouping: .perPin, from: store.sender)
    let saved = try #require(YouiCanvasStorage.loadPins(projectRoot: root.appendingPathComponent("Beta").path).first)
    #expect(saved.isDraft)
    let file = root.appendingPathComponent("Beta/.youi/requests/\(previous.id).json")
    let record = try #require(JSONSerialization.jsonObject(with: Data(contentsOf: file)) as? [String: Any])
    #expect(record["task"] == nil)
}

@Test("Task details never take a cached pin or board from another project")
@MainActor
func canvasTaskProject() async throws {
    let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    defer { try? FileManager.default.removeItem(at: root) }
    let store = try canvasStore(root)
    let pin = CanvasPin(artboardRoute: "/", artboardPath: "/", xFrac: 0.4, yFrac: 0.3, kind: .change,
                        body: "Private feedback", author: nil, isDraft: false, linkedTaskId: "task-b", viewport: "desktop")
    _ = try #require(YouiCanvasStorage.writeYouiRequest(projectRoot: root.appendingPathComponent("Alpha").path,
                                                    projectName: "Alpha", pin: pin))
    await store.loadCanvasForCurrentProject()
    let cached = try #require(store.canvasPins.first)
    #expect(store.linkedCanvasPins(forTaskId: "task-b", projectName: "Alpha") == [cached])
    #expect(store.linkedCanvasPins(forTaskId: "task-b", projectName: "Beta").isEmpty)
    #expect(store.linkedCanvasPins(forTaskId: "task-b", projectName: nil).isEmpty)
    #expect(store.linkedCanvasArtboard(for: cached, projectName: "Beta") == nil)
}

@Test("Submitting options keeps a private draft until the intake writes its task receipt")
@MainActor
func canvasOptionsReceipt() async throws {
    let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    defer { try? FileManager.default.removeItem(at: root) }
    let store = try canvasStore(root)
    await store.loadCanvasForCurrentProject()
    await store.createCanvasPin(session: store.canvasSession, route: "/", path: "/", xFrac: 0.3, yFrac: 0.7, kind: .options,
                                body: "Compare compact headers.", fileImmediately: true)
    let pin = try #require(store.canvasPins.first)
    #expect(pin.isDraft && pin.linkedTaskId == nil)
    let project = root.appendingPathComponent("Alpha")
    #expect(YouiCanvasStorage.loadPins(projectRoot: project.path).first?.isDraft == true)
    let empty = try #require(await CanvasPinIndex.read(root: project.path, previous: nil))
    #expect(empty.byTask.isEmpty)
    let cached = await CanvasPinIndex.read(root: project.path, previous: empty)
    #expect(cached?.revision == empty.revision)
    let file = project.appendingPathComponent(".youi/requests/\(pin.id).json")
    var old = try #require(JSONSerialization.jsonObject(with: Data(contentsOf: file)) as? [String: Any])
    old["canvas"] = ["isDraft": false, "state": "mobile"]
    try JSONSerialization.data(withJSONObject: old).write(to: file)
    let legacy = try #require(YouiCanvasStorage.loadPins(projectRoot: project.path).first)
    #expect(legacy.awaitingOptions)
    #expect(legacy.viewport == "mobile" && !legacy.layoutUnknown)
    _ = try #require(YouiCanvasStorage.writeYouiRequest(projectRoot: project.path, projectName: "Alpha", pin: pin))
    let receipt = project.appendingPathComponent(".youi/requests/\(pin.id).task.json")
    try Data(#"{"schema":"youi.request-task/v1","request":"\#(pin.id)","runner":"Toolroll","task":{"id":"chosen"}}"#.utf8).write(to: receipt)
    await store.loadCanvasForCurrentProject()
    let accepted = try #require(store.canvasPins.first)
    #expect(!accepted.isDraft && accepted.linkedTaskId == "chosen")
    let linked = try #require(await CanvasPinIndex.read(root: project.path, previous: cached))
    #expect(linked.byTask["chosen"]?.first?.id == pin.id)
    try FileManager.default.removeItem(at: receipt)
    let removed = await CanvasPinIndex.read(root: project.path, previous: linked)
    #expect(removed?.byTask.isEmpty == true)
}

private final class CanvasFilingProtocol: URLProtocol {
    private static let lock = NSLock()
    nonisolated(unsafe) private static var attempts: [[String]] = []
    static var filings: [[String]] { lock.withLock { attempts } }

    override class func canInit(with request: URLRequest) -> Bool { request.url?.host == "canvas-filing.invalid" }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }

    override func startLoading() {
        var data = request.httpBody ?? Data()
        if let stream = request.httpBodyStream {
            stream.open()
            defer { stream.close() }
            var bytes = [UInt8](repeating: 0, count: 4096)
            while stream.hasBytesAvailable {
                let count = stream.read(&bytes, maxLength: bytes.count)
                guard count > 0 else { break }
                data.append(bytes, count: count)
            }
        }
        if let payload = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
           let argv = payload["argv"] as? [String], payload["files"] as? [String: String] == [:] {
            Self.lock.withLock { Self.attempts.append(argv) }
        }
        client?.urlProtocol(self, didFailWithError: URLError(.networkConnectionLost))
    }

    override func stopLoading() {}
}

@Test("A retry from a reopened pin keeps the exact Just code filing")
@MainActor
func canvasJustCodeRetry() async throws {
    let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    defer { try? FileManager.default.removeItem(at: root) }
    try #require(URLProtocol.registerClass(CanvasFilingProtocol.self))
    defer { URLProtocol.unregisterClass(CanvasFilingProtocol.self) }
    let profiles = ProfileStore(fileURL: root.appendingPathComponent("profiles.json"))
    try profiles.save(profile: .init(name: "studio", origin: "https://canvas-filing.invalid", account: "alex", token: ""))
    let store = try canvasStore(root)
    await store.loadCanvasForCurrentProject()
    let surface = AppSurface(id: "ios", kind: "ios", label: "Phone",
                             build: AppSurfaceBuild(project: "App.xcodeproj", scheme: "App", bundleId: "dev.test.app"),
                             device: "iPhone", paths: ["ios"], appearances: ["light"], screens: [])
    store.canvasAppSections = [CanvasAppSection(surface: surface, stateKey: "preview", captures: nil)]
    var board = CanvasArtboard(route: "Inbox", path: "app:ios/inbox", x: 0, y: 0)
    board.surface = surface.id
    board.appearance = "light"
    store.canvasAppArtboards = [board]
    await store.createCanvasPin(session: store.canvasSession, route: board.route, path: board.path, xFrac: 0.3, yFrac: 0.7,
                                kind: .change, body: "Align the filter.\nKeep the label.", appBoardId: board.id,
                                fileImmediately: true, planFirst: false)
    let reopened = try canvasStore(root)
    await reopened.loadCanvasForCurrentProject()
    let pin = try #require(reopened.draftCanvasPins.first)
    await reopened.submitPins([pin], grouping: .perPin, from: reopened.sender)
    let first = try #require(CanvasFilingProtocol.filings.first)
    #expect(first.contains("--just-code"))
    #expect(first.contains { $0.contains("iPhone · Inbox") })
    #expect(reopened.canvasAppSections.isEmpty)
    #expect(first.contains(CanvasPinTaskText.filingKey(project: "Alpha", batch: [pin])))
    #expect(CanvasFilingProtocol.filings == [first, first])

    let file = root.appendingPathComponent("Alpha/.youi/requests/\(pin.id).json")
    var edited = try #require(JSONSerialization.jsonObject(with: Data(contentsOf: file)) as? [String: Any])
    edited["body"] = "Remove the filter."
    try JSONSerialization.data(withJSONObject: edited).write(to: file)
    await reopened.loadCanvasForCurrentProject(reloadTiles: true)
    await reopened.submitDraftPins(grouping: .perPin)
    #expect(CanvasFilingProtocol.filings.count == 2)
}

@Test("A project switch during capture leaves the unsent feedback only in its original project", arguments: [true, false])
@MainActor
func canvasCaptureSwitch(canWrite: Bool) async throws {
    let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    defer { try? FileManager.default.removeItem(at: root) }
    let store = try canvasStore(root)
    await store.loadCanvasForCurrentProject()
    let session = store.canvasSession
    let prompt = "Keep the search field visible.\nMove the filters below it."
    let pending = try #require(store.prepareCanvasPin(session: session, route: "/", path: "/", xFrac: 0.3,
                                                       yFrac: 0.7, kind: .change, body: prompt))
    let original = root.appendingPathComponent("Alpha")
    if !canWrite { try Data().write(to: original.appendingPathComponent(".youi")) }
    store.selectedProject = "Beta"
    await store.loadCanvasForCurrentProject()
    var editor = prompt
    await store.saveCanvasPin(pending, screenshotPNG: Data([1]), requiresScreenshot: true, fileImmediately: true) { editor = "" }
    #expect(editor == prompt)
    #expect(store.canvasDraftProblem != nil)
    #expect(store.canvasPins.isEmpty)
    #expect(YouiCanvasStorage.loadPins(projectRoot: root.appendingPathComponent("Beta").path).isEmpty)
    #expect(YouiCanvasStorage.loadPins(projectRoot: original.path).map(\.body) == (canWrite ? [prompt] : []))
    #expect(store.notice?.kind == .refusal)
    store.selectedProject = "Alpha"
    await store.loadCanvasForCurrentProject()
    let draft = try #require(store.draftCanvasPins.first)
    #expect(draft.body == prompt)
    #expect(draft.screenshotPath == nil)
    #expect(draft.linkedTaskId == nil)
    #expect(draft.projectRoot == store.canvasProjectRoot)
    #expect(draft.canvasSession == store.canvasSession)
}

@Test("The editor releases feedback only after both the screenshot and the draft are saved")
@MainActor
func canvasCaptureSave() async throws {
    let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    defer { try? FileManager.default.removeItem(at: root) }
    let store = try canvasStore(root)
    await store.loadCanvasForCurrentProject()
    let prompt = "Keep the search field visible."
    var editor = prompt
    let pending = try #require(store.prepareCanvasPin(session: store.canvasSession, route: "/", path: "/", xFrac: 0.3,
                                                       yFrac: 0.7, kind: .change, body: prompt))
    await store.saveCanvasPin(pending, requiresScreenshot: true, fileImmediately: true) { editor = "" }
    #expect(editor == prompt && store.canvasPins.isEmpty)
    let blocked = root.appendingPathComponent("Alpha/.youi")
    try Data().write(to: blocked)
    await store.saveCanvasPin(pending, fileImmediately: true) { editor = "" }
    #expect(editor == prompt && store.canvasPins.isEmpty)
    try FileManager.default.removeItem(at: blocked)
    let shot = Data([1, 2, 3])
    await store.saveCanvasPin(pending, screenshotPNG: shot, requiresScreenshot: true, fileImmediately: false) {
        let saved = YouiCanvasStorage.loadPins(projectRoot: root.appendingPathComponent("Alpha").path)
        #expect(saved.map(\.body) == [prompt])
        if let path = saved.first?.screenshotPath {
            #expect((try? Data(contentsOf: root.appendingPathComponent("Alpha/" + path))) == shot)
            editor = ""
        }
    }
    #expect(editor.isEmpty)
    #expect(store.draftCanvasPins.count == 1)
}


@Test("Returning to a shorter Page leaves the reader free to scroll")
@MainActor
func canvasPageReturn() {
    let scroll = NSScrollView(frame: NSRect(x: 0, y: 0, width: 400, height: 300))
    let document = NSView(frame: NSRect(x: 0, y: 0, width: 400, height: 600))
    scroll.documentView = document
    let anchor = PageScrollAnchor.Anchor()
    document.addSubview(anchor)
    anchor.target = 800
    anchor.layout()
    #expect(scroll.documentVisibleRect.maxY == document.bounds.maxY)
    document.scroll(.zero)
    anchor.layout()
    #expect(scroll.documentVisibleRect.minY == 0)
}

@Test("A Page keeps its last task on a failed refresh and drops a cancelled response")
@MainActor
func canvasPageRefresh() async {
    let detail = CanvasPageDetail(project: .init(id: "shop", name: "Shop"),
        page: .init(slug: "notes", path: "docs/pages/notes.md",
                    frontmatter: .init(title: "Notes", genre: "note", status: "active"), digest: "saved",
                    body: "[[live:tasks limit=8]]\n[[roadmap:view=list]]"), canEdit: false, options: [], returns: [])
    let parsed = PageBlock.parse(detail.page.body)
    let reader = PageBlockReader()
    reader.visible = [0]
    let date = Date(timeIntervalSince1970: 1_700_000_000)
    let row = PageBlocksReply.Row(id: "cart", title: "Check the discount", status: "Ready")
    let reply = PageBlocksReply(detail: detail, requested: "0", at: date, blocks: [.init(index: 0, block: parsed[0], rows: [row])])
    await reader.load(.first, detail: detail, parsed: parsed) { ref in
        ref == "capabilities" ? PageBlocksReply(supported: true) : reply
    }?.value
    #expect(reader.saved[0]?.block.rows.first?.id == "cart")
    #expect(reader.saved[1] == nil)
    let fresh = reader.load(.foreground, detail: detail, parsed: parsed, now: date.addingTimeInterval(60)) { _ in reply }
    #expect(fresh == nil)
    await reader.load(.foreground, detail: detail, parsed: parsed, now: date.addingTimeInterval(61)) { _ in
        throw URLError(.notConnectedToInternet)
    }?.value
    #expect(reader.saved[0]?.date == date)
    #expect(reader.failed == [0])
    await reader.load(.refresh, detail: detail, parsed: parsed) { _ in
        reader.stop()
        return reply
    }?.value
    #expect(reader.failed == [0])
    await reader.load(.refresh, detail: detail, parsed: parsed) { _ in reply }?.value
    #expect(reader.failed.isEmpty)
    await reader.load(.refresh, detail: detail, parsed: parsed) { _ in PageBlocksReply(supported: false) }?.value
    #expect(reader.supported == false && reader.saved.isEmpty)
}

@Test("Canvas viewports require a known account, installation and project root")
func canvasViewportScope() throws {
    func key(_ account: String, _ install: String, _ root: String) -> String? {
        CanvasViewportPersistence.storageKey(owner: WorkspaceIdentity(account: account, install: install,
                                                                     origin: "https://team.example"), root: root)
    }
    let original = try #require(key("alex", "home", "/repos/shop"))
    #expect(key("alex", "home", "/repos/site") != original)
    #expect(key("sam", "home", "/repos/shop") != original)
    #expect(key("alex", "office", "/repos/shop") != original)
    #expect(key("alex", "", "/repos/shop") == nil)
    #expect(key("alex", "home", "shop") == nil)
}
