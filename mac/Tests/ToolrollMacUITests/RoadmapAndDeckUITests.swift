import AppKit
import Foundation
import SwiftUI
import Testing
import ToolrollCore
@testable import ToolrollRoadmapUI
import ToolrollShared

private struct RecordedUIRequest: Sendable {
    let method: String
    let path: String
    let query: String?
    let body: String
}

private final class UITestStubServer: @unchecked Sendable {
    private let lock = NSLock()
    private var recorded: [RecordedUIRequest] = []
    private let handler: @Sendable (String, String, String?, String) -> (Int, Data)

    init(handler: @escaping @Sendable (String, String, String?, String) -> (Int, Data)) {
        self.handler = handler
    }

    var requests: [RecordedUIRequest] {
        lock.lock(); defer { lock.unlock() }
        return recorded
    }

    func hasRequest(method: String, path: String, bodyContains: String? = nil) -> Bool {
        requests.contains { req in
            req.method == method && req.path == path && (bodyContains == nil || req.body.contains(bodyContains!))
        }
    }

    func writeCount() -> Int {
        requests.filter { $0.method != "GET" }.count
    }

    func handle(method: String, path: String, query: String?, body: String) -> (Int, Data) {
        lock.lock()
        recorded.append(RecordedUIRequest(method: method, path: path, query: query, body: body))
        lock.unlock()
        return handler(method, path, query, body)
    }
}

private enum UITestStubRegistry {
    private static let lock = NSLock()
    nonisolated(unsafe) private static var servers: [Int: UITestStubServer] = [:]
    nonisolated(unsafe) private static var nextPort = 48_200

    static func register(_ server: UITestStubServer) -> Int {
        lock.lock(); defer { lock.unlock() }
        nextPort += 1
        servers[nextPort] = server
        return nextPort
    }

    static func server(for port: Int) -> UITestStubServer? {
        lock.lock(); defer { lock.unlock() }
        return servers[port]
    }
}

private final class UITestStubURLProtocol: URLProtocol {
    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }

    override func startLoading() {
        guard let url = request.url, let port = url.port, let server = UITestStubRegistry.server(for: port) else {
            client?.urlProtocol(self, didFailWithError: URLError(.cannotConnectToHost))
            return
        }
        var bodyData = request.httpBody ?? Data()
        if bodyData.isEmpty, let stream = request.httpBodyStream {
            stream.open()
            var buf = [UInt8](repeating: 0, count: 4096)
            while stream.hasBytesAvailable {
                let n = stream.read(&buf, maxLength: buf.count)
                if n <= 0 { break }
                bodyData.append(buf, count: n)
            }
            stream.close()
        }
        let bodyText = String(data: bodyData, encoding: .utf8) ?? ""
        let (status, replyData) = server.handle(
            method: request.httpMethod ?? "GET",
            path: url.path,
            query: url.query,
            body: bodyText
        )
        let response = HTTPURLResponse(url: url, statusCode: status, httpVersion: "HTTP/1.1", headerFields: ["Content-Type": "application/json"])!
        client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
        client?.urlProtocol(self, didLoad: replyData)
        client?.urlProtocolDidFinishLoading(self)
    }

    override func stopLoading() {}

    static func session() -> URLSession {
        let cfg = URLSessionConfiguration.ephemeral
        cfg.protocolClasses = [UITestStubURLProtocol.self]
        return URLSession(configuration: cfg)
    }
}

@Suite("Mac Roadmap & Decide Deck UI Checks")
@MainActor
struct RoadmapAndDeckUITests {
    private nonisolated static func jsonData<T: Encodable>(_ value: T) -> Data {
        try! JSONEncoder().encode(value)
    }

    private nonisolated static func mutatedOK(itemId: String = "rm-1") -> Data {
        jsonData(RoadmapMutatedResponse(
            version: 1, ok: true, error: nil, message: nil,
            itemId: itemId, itemVersion: 3, seq: 20, affected: 1, replayed: false
        ))
    }

    private static func waitUntil(_ condition: () -> Bool) async throws {
        for _ in 0..<80 {
            if condition() { return }
            try await Task.sleep(for: .milliseconds(10))
        }
    }

    private static func makeClient(server: UITestStubServer) -> (ToolrollClient, Int) {
        let port = UITestStubRegistry.register(server)
        let creds = LocalSessionCredentials(
            origin: "http://127.0.0.1:\(port)",
            account: "alex",
            cookieHeader: "tr_s=test",
            csrf: "csrf-ui",
            key: "key-ui",
            epoch: "e1",
            databasePath: "/nonexistent/orders.db"
        )
        return (ToolrollClient(localSession: creds, session: UITestStubURLProtocol.session()), port)
    }

    @Test("RoadmapWorkspaceView, RoadmapInspectorView, and DecideDeckMacView render via NSHostingView in Light and Dark without crash")
    func viewsMountCleanlyInAppKit() {
        let roadmapController = RoadmapController()
        roadmapController.configure(client: nil, isDemo: true, viewerName: "alex", originURL: "http://127.0.0.1:4000")

        let decideController = DecideDeckController()
        decideController.configure(client: nil, isDemo: true)

        for appearanceName: NSAppearance.Name in [.aqua, .darkAqua] {
            let appearance = NSAppearance(named: appearanceName)

            let boardHost = NSHostingView(rootView: RoadmapWorkspaceView(controller: roadmapController))
            boardHost.appearance = appearance
            boardHost.frame = NSRect(x: 0, y: 0, width: 1120, height: 740)
            boardHost.layoutSubtreeIfNeeded()
            #expect(boardHost.fittingSize.width > 0)

            let inspectorHost = NSHostingView(rootView: RoadmapInspectorView(controller: roadmapController))
            inspectorHost.appearance = appearance
            inspectorHost.frame = NSRect(x: 0, y: 0, width: 380, height: 740)
            inspectorHost.layoutSubtreeIfNeeded()
            #expect(inspectorHost.fittingSize.height > 0)

            let deckHost = NSHostingView(rootView: DecideDeckMacView(controller: decideController))
            deckHost.appearance = appearance
            deckHost.frame = NSRect(x: 0, y: 0, width: 820, height: 640)
            deckHost.layoutSubtreeIfNeeded()
            #expect(deckHost.fittingSize.width > 0)
        }
    }

    @Test("Linear keys drive board/list toggle, quick actions, Shift+F last-filter pop, Opt+Shift+F clear all, and ⌘. copy")
    func linearKeysDriveRoadmapUI() async throws {
        let server = UITestStubServer { method, path, _, _ in
            if method == "GET" && path == "/engine/roadmap" {
                return (200, Self.jsonData(DemoFixtures.roadmapBoard))
            }
            if method == "GET" && path.hasPrefix("/engine/roadmap/items/") {
                return (200, Self.jsonData(DemoFixtures.roadmapDetail(for: "rm-1")))
            }
            return (200, Self.mutatedOK())
        }
        let (client, port) = Self.makeClient(server: server)
        let controller = RoadmapController()
        var copied: [String] = []
        controller.copyHandler = { copied.append($0) }
        controller.configure(client: client, isDemo: false, viewerName: "alex", originURL: "http://127.0.0.1:\(port)")
        await controller.reloadBoard()

        #expect(controller.layout == .board)
        #expect(controller.handleKey(RoadmapKeyInput(key: "b", command: true)) == .action(.toggleLayout))
        #expect(controller.layout == .list)

        #expect(controller.handleKey(RoadmapKeyInput(key: " ")) == .action(.peek))
        #expect(controller.peekCard?.id == "rm-1")
        #expect(controller.handleKey(RoadmapKeyInput(key: "Escape")) == .action(.escape))
        #expect(controller.peekCard == nil)

        #expect(controller.handleKey(RoadmapKeyInput(key: "p")) == .action(.priority))
        #expect(controller.activeQuickAction?.kind == .priority)
        #expect(controller.activeQuickAction?.itemId == "rm-1")
        #expect(controller.handleKey(RoadmapKeyInput(key: "Escape")) == .action(.escape))
        #expect(controller.activeQuickAction == nil)

        #expect(controller.handleKey(RoadmapKeyInput(key: "i")) == .action(.assignMe))
        try await Self.waitUntil { server.hasRequest(method: "PATCH", path: "/engine/roadmap/items/rm-1", bodyContains: "\"alex\"") }
        #expect(server.hasRequest(method: "PATCH", path: "/engine/roadmap/items/rm-1", bodyContains: "\"alex\""))

        #expect(controller.handleKey(RoadmapKeyInput(key: ".", command: true)) == .action(.copyId))
        #expect(copied == ["rm-1"])
        #expect(controller.statusLine == "Copied rm-1.")

        var q1 = controller.query
        q1.priorities = [3]
        await controller.applyQuery(q1)
        var q2 = controller.query
        q2.blocked = "only"
        await controller.applyQuery(q2)
        #expect(controller.query.priorities == [3] && controller.query.blocked == "only")

        #expect(controller.handleKey(RoadmapKeyInput(key: "f", shift: true)) == .action(.filterClearLast))
        try await Self.waitUntil { controller.query.blocked == nil }
        #expect(controller.query.blocked == nil)
        #expect(controller.query.priorities == [3])

        #expect(controller.handleKey(RoadmapKeyInput(key: "f", shift: true, option: true)) == .action(.filterClearAll))
        try await Self.waitUntil { controller.query.priorities.isEmpty }
        #expect(controller.query.priorities.isEmpty)
    }

    @Test("Inspector edits persist through StubHTTP, update item state, and undo cleanly with ⌘Z")
    func inspectorEditsAndUndo() async throws {
        let server = UITestStubServer { method, path, _, _ in
            if method == "GET" && path == "/engine/roadmap" {
                return (200, Self.jsonData(DemoFixtures.roadmapBoard))
            }
            if method == "GET" && path == "/engine/roadmap/items/rm-1" {
                return (200, Self.jsonData(DemoFixtures.roadmapDetail(for: "rm-1")))
            }
            return (200, Self.mutatedOK())
        }
        let (client, port) = Self.makeClient(server: server)
        let controller = RoadmapController()
        controller.configure(client: client, isDemo: false, viewerName: "alex", originURL: "http://127.0.0.1:\(port)")
        await controller.reloadBoard()
        await controller.openItem("rm-1")

        #expect(await controller.updatePriority(itemId: "rm-1", priority: 1) == true)
        #expect(await controller.updateTitleAndBody(itemId: "rm-1", title: "Updated retry backoff", body: "New details") == true)
        #expect(await controller.mutateLabels(itemId: "rm-1", add: ["area=mac"]) == true)
        #expect(await controller.addComment(itemId: "rm-1", body: "Verified in Mac inspector") == true)
        #expect(await controller.addDependency(itemId: "rm-1", kind: "blocks", targetItemId: "rm-2", reversed: true) == true)

        #expect(server.hasRequest(method: "PATCH", path: "/engine/roadmap/items/rm-1", bodyContains: "\"priority\":1"))
        #expect(server.hasRequest(method: "PATCH", path: "/engine/roadmap/items/rm-1", bodyContains: "Updated retry backoff"))
        #expect(server.hasRequest(method: "POST", path: "/engine/roadmap/items/rm-1/labels", bodyContains: "area=mac"))
        #expect(server.hasRequest(method: "POST", path: "/engine/roadmap/items/rm-1/comments", bodyContains: "Verified in Mac inspector"))
        #expect(server.hasRequest(method: "POST", path: "/engine/roadmap/items/rm-2/deps", bodyContains: "\"targetItemId\":\"rm-1\""))

        #expect(controller.undoCoordinator.undo() == true)
        try await Self.waitUntil { server.hasRequest(method: "POST", path: "/engine/roadmap/items/rm-1/labels", bodyContains: "\"remove\":[\"area=mac\"]") }
        #expect(server.hasRequest(method: "POST", path: "/engine/roadmap/items/rm-1/labels", bodyContains: "\"remove\":[\"area=mac\"]"))
    }

    @Test("Decide Deck ←/→ swipe holds 4s unsent, ⌘Z restores with zero HTTP calls, and blocked cards show inline reason banner")
    func decideDeckSwipeAndUndoHoldUI() async throws {
        let server = UITestStubServer { method, path, _, _ in
            if method == "GET" && path == "/engine/decide/deck" {
                return (200, Self.jsonData(DemoFixtures.decideDeck))
            }
            return (200, Self.mutatedOK())
        }
        let (client, _) = Self.makeClient(server: server)
        let suiteName = "com.toolroll.tests.decide.ui.\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: suiteName)!
        defer { defaults.removePersistentDomain(forName: suiteName) }

        let controller = DecideDeckController(defaults: defaults)
        #expect(controller.isEnabled == false)
        controller.configure(client: client, isDemo: false)
        await controller.reload()
        #expect(controller.cards.count == 3)

        controller.jumpTo(index: 1)
        let t0 = Date(timeIntervalSince1970: 1_700_000_000)
        let v1 = controller.triggerSwipe(.right, now: t0, autoFlush: false)
        #expect(v1.allowed == true)
        #expect(controller.pendingCommit?.card.id == "roadmap:rm-1")
        #expect(controller.statusLine?.contains("⌘Z to undo") == true)
        #expect(server.writeCount() == 0)

        #expect(controller.undoHeldCommit() == true)
        #expect(controller.currentCard?.id == "roadmap:rm-1")
        #expect(server.writeCount() == 0)

        _ = controller.triggerSwipe(.right, now: t0, autoFlush: false)
        await controller.flushDue(at: t0.addingTimeInterval(4.5))
        #expect(server.hasRequest(method: "POST", path: "/engine/roadmap/items/rm-1/move"))

        let beforeWrites = server.writeCount()
        if let secIdx = controller.cards.firstIndex(where: { $0.hasSecurityFinding }) {
            controller.jumpTo(index: secIdx)
            let blockedVerdict = controller.triggerSwipe(.right, now: t0, autoFlush: false)
            #expect(blockedVerdict.allowed == false)
            #expect(blockedVerdict.blockCode == "security-finding")
            #expect(controller.reasonBanner?.isEmpty == false)
            #expect(server.writeCount() == beforeWrites)
        } else {
            Issue.record("Expected security-finding fixture card in demo deck")
        }
    }

    @Test("Zero toasts and zero amber/warning colors in Mac Roadmap and Decide Deck UI sources")
    func zeroToastsAndZeroAmberGuard() throws {
        let thisFile = URL(fileURLWithPath: #filePath)
        let macRoot = thisFile
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .deletingLastPathComponent()
        let uiDir = macRoot.appendingPathComponent("Sources/ToolrollRoadmapUI")
        let files = try FileManager.default.contentsOfDirectory(at: uiDir, includingPropertiesForKeys: nil)
            .filter { $0.pathExtension == "swift" }
        #expect(files.count >= 4)

        for file in files {
            let content = try String(contentsOf: file, encoding: .utf8)
            let lower = content.lowercased()
            #expect(!lower.contains("toast(") && !lower.contains("toastview") && !lower.contains("showtoast"), "Found toast usage in \(file.lastPathComponent)")
            #expect(!content.contains("Color.yellow") && !content.contains("Color.orange") && !content.contains(".warning"), "Found amber/warning color in \(file.lastPathComponent)")
        }
    }

    @Test("Automatic deck expiry completes HTTP through URLSession without cancelling its own task")
    func decideDeckAutomaticExpiryCompletesOverURLSession() async throws {
        let fastDeck = DecideDeckResponse(
            version: 1,
            generatedAt: DemoFixtures.decideDeck.generatedAt,
            project: nil,
            projectName: "All projects",
            totalCount: DemoFixtures.decideDeck.cards.count,
            needsYouCount: 2,
            roadmapInboxCount: 1,
            canAct: true,
            undoWindowMs: 500,
            room: "workspace",
            cards: DemoFixtures.decideDeck.cards
        )
        let server = UITestStubServer { method, path, _, _ in
            if method == "GET" && path == "/engine/decide/deck" {
                return (200, Self.jsonData(fastDeck))
            }
            return (200, Self.mutatedOK())
        }
        let (client, _) = Self.makeClient(server: server)
        let suiteName = "com.toolroll.tests.autoexpiry.\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: suiteName)!
        defer { defaults.removePersistentDomain(forName: suiteName) }

        let controller = DecideDeckController(defaults: defaults)
        controller.configure(client: client, isDemo: false, viewerName: "alex", originURL: "http://127.0.0.1")
        await controller.reload()
        controller.jumpTo(index: 1) // roadmap:rm-1

        let verdict = controller.triggerSwipe(.right, autoFlush: true)
        #expect(verdict.allowed == true)
        #expect(controller.pendingCommits.count == 1)
        #expect(server.writeCount() == 0)

        // Wait on the real URLSession POST arriving after automatic expiry (bounded wait).
        for _ in 0..<250 {
            if server.hasRequest(method: "POST", path: "/engine/roadmap/items/rm-1/move")
                && controller.pendingCommits.isEmpty
                && controller.sendingLabels.isEmpty {
                break
            }
            try await Task.sleep(for: .milliseconds(10))
        }
        #expect(server.hasRequest(method: "POST", path: "/engine/roadmap/items/rm-1/move"))
        #expect(controller.pendingCommits.isEmpty)
        #expect(controller.reasonBanner == nil)
        #expect(controller.statusLine?.contains("Moved rm-1") == true)
    }

    @Test("Second swipe before expiry does not flush the first act early; each act keeps its own Undo window")
    func decideDeckTwoSwipesBeforeExpiry() async throws {
        let server = UITestStubServer { method, path, _, _ in
            if method == "GET" && path == "/engine/decide/deck" {
                return (200, Self.jsonData(DemoFixtures.decideDeck))
            }
            if method == "GET" && path == "/t/t-auth-refresh/approval" {
                return (200, Self.jsonData(DemoFixtures.approvalCard(for: "t-auth-refresh")!))
            }
            return (200, Self.mutatedOK())
        }
        let (client, _) = Self.makeClient(server: server)
        let suiteName = "com.toolroll.tests.twoswipe.\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: suiteName)!
        defer { defaults.removePersistentDomain(forName: suiteName) }

        let controller = DecideDeckController(defaults: defaults)
        controller.configure(client: client, isDemo: false, viewerName: "alex", originURL: "http://127.0.0.1")
        await controller.reload()
        #expect(controller.cards.count == 3)

        // Swipe A (index 0: task:t-auth-refresh), then swipe B (now index 0: roadmap:rm-1) 1s later.
        let t0 = Date(timeIntervalSince1970: 1_700_000_000)
        #expect(controller.triggerSwipe(.right, now: t0, autoFlush: true).allowed == true)
        #expect(controller.triggerSwipe(.right, now: t0.addingTimeInterval(1.0), autoFlush: true).allowed == true)

        #expect(server.writeCount() == 0)
        #expect(controller.pendingCommits.map(\.card.id) == ["task:t-auth-refresh", "roadmap:rm-1"])

        // ⌘Z undoes B first, keeping A still held unsent.
        #expect(controller.undoHeldCommit() == true)
        #expect(controller.pendingCommits.map(\.card.id) == ["task:t-auth-refresh"])
        #expect(controller.currentCard?.id == "roadmap:rm-1")
        #expect(server.writeCount() == 0)

        // Second ⌘Z undoes A as well — zero writes ever sent.
        #expect(controller.undoHeldCommit() == true)
        #expect(controller.pendingCommits.isEmpty)
        #expect(controller.currentCard?.id == "task:t-auth-refresh")
        #expect(server.writeCount() == 0)

        // Re-stage both at t0 and t0+2s; flushing at t0+4.1s sends ONLY A, leaving B still undoable.
        controller.jumpTo(index: 0)
        #expect(controller.triggerSwipe(.right, now: t0, autoFlush: false).allowed == true)
        #expect(controller.triggerSwipe(.right, now: t0.addingTimeInterval(2.0), autoFlush: false).allowed == true)
        await controller.flushDue(at: t0.addingTimeInterval(4.1))
        #expect(controller.pendingCommits.map(\.card.id) == ["roadmap:rm-1"])
        #expect(!server.hasRequest(method: "POST", path: "/engine/roadmap/items/rm-1/move"))
        #expect(controller.undoHeldCommit() == true)
        #expect(controller.pendingCommits.isEmpty)
    }

    @Test("Decide Deck shows N of M when capped and loads next page via cursor")
    func decideDeckNOfMAndCursorPagination() async throws {
        let page1 = DecideDeckResponse(
            version: 1,
            generatedAt: DemoFixtures.decideDeck.generatedAt,
            project: nil,
            projectName: "All projects",
            totalCount: 3,
            needsYouCount: 2,
            roadmapInboxCount: 1,
            canAct: true,
            undoWindowMs: 4000,
            room: "workspace",
            hasMore: true,
            nextCursor: "cursor-page-2",
            cards: Array(DemoFixtures.decideDeck.cards.prefix(2))
        )
        let page2 = DecideDeckResponse(
            version: 1,
            generatedAt: DemoFixtures.decideDeck.generatedAt,
            project: nil,
            projectName: "All projects",
            totalCount: 3,
            needsYouCount: 2,
            roadmapInboxCount: 1,
            canAct: true,
            undoWindowMs: 4000,
            room: "workspace",
            hasMore: nil,
            nextCursor: nil,
            cards: [DemoFixtures.decideDeck.cards[2]]
        )
        let server = UITestStubServer { method, path, query, _ in
            if method == "GET" && path == "/engine/decide/deck" {
                if query?.contains("cursor=cursor-page-2") == true {
                    return (200, Self.jsonData(page2))
                }
                return (200, Self.jsonData(page1))
            }
            return (200, Self.mutatedOK())
        }
        let (client, _) = Self.makeClient(server: server)
        let suiteName = "com.toolroll.tests.paging.\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: suiteName)!
        defer { defaults.removePersistentDomain(forName: suiteName) }

        let controller = DecideDeckController(defaults: defaults)
        controller.configure(client: client, isDemo: false, viewerName: "alex", originURL: "http://127.0.0.1")
        await controller.reload()

        #expect(controller.cards.count == 2)
        #expect(controller.isTruncated == true)
        #expect(controller.paginationLabel == "2 of 3")
        #expect(controller.remainingCount == 3)
        #expect(controller.hasMoreCursor == true)

        // Mount view with truncated state to confirm clean rendering.
        let host = NSHostingView(rootView: DecideDeckMacView(controller: controller))
        host.frame = NSRect(x: 0, y: 0, width: 820, height: 640)
        host.layoutSubtreeIfNeeded()
        #expect(host.fittingSize.width > 0)

        await controller.loadMore()
        #expect(controller.cards.count == 3)
        #expect(controller.isTruncated == false)
        #expect(controller.paginationLabel == nil)
        #expect(controller.hasMoreCursor == false)
        #expect(server.requests.contains { $0.path == "/engine/decide/deck" && $0.query == "cursor=cursor-page-2" })
    }

    @Test("Shortcuts act on focused item B after open A -> j, both with hidden inspector and visible inspector")
    func shortcutsActOnFocusedItemNotPreviouslyInspected() async throws {
        let server = UITestStubServer { method, path, _, _ in
            if method == "GET" && path == "/engine/roadmap" {
                return (200, Self.jsonData(DemoFixtures.roadmapBoard))
            }
            if method == "GET" && path == "/engine/roadmap/items/rm-1" {
                return (200, Self.jsonData(DemoFixtures.roadmapDetail(for: "rm-1")))
            }
            if method == "GET" && path == "/engine/roadmap/items/rm-2" {
                return (200, Self.jsonData(DemoFixtures.roadmapDetail(for: "rm-2")))
            }
            if method == "POST" && path == "/engine/roadmap/items/rm-2/promote-preview" {
                return (200, Self.jsonData(RoadmapPromotePreviewResponse(
                    version: 1,
                    itemId: "rm-2",
                    itemVersion: 1,
                    boardId: "global",
                    proposalDigest: "dig-2",
                    repo: "/repos/toolroll",
                    title: "Preserve scroll position",
                    goal: "Goal",
                    outOfScope: nil,
                    touches: [],
                    acceptance: [],
                    contentProvenance: "person",
                    createdVia: "mac",
                    quarantined: false,
                    planning: "skip",
                    deliverable: "code",
                    checks: nil,
                    existingTaskIds: [],
                    requiresAdditionalAck: false,
                    allowAdditionalTask: false,
                    projects: DemoFixtures.roadmapProjects
                )))
            }
            return (200, Self.mutatedOK(itemId: "rm-2"))
        }
        let (client, port) = Self.makeClient(server: server)
        let controller = RoadmapController()
        var copied: [String] = []
        controller.copyHandler = { copied.append($0) }
        controller.configure(client: client, isDemo: false, viewerName: "alex", originURL: "http://127.0.0.1:\(port)")
        await controller.reloadBoard()

        // 1. Open A (rm-1), hide inspector, move focus to B (rm-2) with j, then mutate B.
        controller.isInspectorVisible = true
        await controller.openItem("rm-1")
        #expect(controller.selectedItemId == "rm-1")
        controller.isInspectorVisible = false

        #expect(controller.handleKey(RoadmapKeyInput(key: "j")) == .action(.moveDown))
        #expect(controller.focusedItemId == "rm-2")
        #expect(controller.activeTargetItemId == "rm-2")

        #expect(controller.handleKey(RoadmapKeyInput(key: "i")) == .action(.assignMe))
        try await Self.waitUntil { server.hasRequest(method: "PATCH", path: "/engine/roadmap/items/rm-2", bodyContains: "\"alex\"") }
        #expect(server.hasRequest(method: "PATCH", path: "/engine/roadmap/items/rm-2", bodyContains: "\"alex\""))
        #expect(!server.hasRequest(method: "PATCH", path: "/engine/roadmap/items/rm-1"))

        #expect(controller.handleKey(RoadmapKeyInput(key: "s")) == .action(.status))
        #expect(controller.activeQuickAction == RoadmapQuickActionPrompt(kind: .status, itemId: "rm-2"))
        _ = controller.handleKey(RoadmapKeyInput(key: "Escape"))

        #expect(controller.handleKey(RoadmapKeyInput(key: "p")) == .action(.priority))
        #expect(controller.activeQuickAction == RoadmapQuickActionPrompt(kind: .priority, itemId: "rm-2"))
        _ = controller.handleKey(RoadmapKeyInput(key: "Escape"))

        #expect(controller.handleKey(RoadmapKeyInput(key: "l")) == .action(.labelAdd))
        #expect(controller.activeQuickAction == RoadmapQuickActionPrompt(kind: .labelAdd, itemId: "rm-2"))
        _ = controller.handleKey(RoadmapKeyInput(key: "Escape"))

        #expect(controller.handleKey(RoadmapKeyInput(key: "t")) == .action(.promote))
        try await Self.waitUntil { controller.promoteItemId == "rm-2" && !controller.isPromoteLoading }
        #expect(controller.promoteItemId == "rm-2")
        controller.promoteItemId = nil

        #expect(controller.handleKey(RoadmapKeyInput(key: ".", command: true)) == .action(.copyId))
        #expect(copied == ["rm-2"])

        // Clearing focus via Escape with hidden inspector leaves no target (never mutates hidden rm-1).
        #expect(controller.handleKey(RoadmapKeyInput(key: "Escape")) == .action(.escape))
        #expect(controller.focusedItemId == nil)
        #expect(controller.activeTargetItemId == nil)
        let writesBeforeHiddenAssign = server.writeCount()
        #expect(controller.handleKey(RoadmapKeyInput(key: "i")) == .action(.assignMe))
        try await Task.sleep(for: .milliseconds(50))
        #expect(server.writeCount() == writesBeforeHiddenAssign)

        // 2. Visible inspector: open A (rm-1), press j -> focus AND inspector selection move to B (rm-2).
        controller.isInspectorVisible = true
        await controller.openItem("rm-1")
        #expect(controller.handleKey(RoadmapKeyInput(key: "j")) == .action(.moveDown))
        #expect(controller.focusedItemId == "rm-2")
        #expect(controller.selectedItemId == "rm-2")
        try await Self.waitUntil { controller.selectedDetail?.item.id == "rm-2" }
        #expect(controller.selectedDetail?.item.id == "rm-2")
    }

    @Test("A shortcut pressed just before a workspace switch is dropped, never sent as the new account")
    func shortcutDroppedAcrossWorkspaceSwitch() async throws {
        func stub() -> UITestStubServer {
            UITestStubServer { method, path, _, _ in
                if method == "GET" && path == "/engine/roadmap" { return (200, Self.jsonData(DemoFixtures.roadmapBoard)) }
                if method == "GET" && path.hasPrefix("/engine/roadmap/items/") {
                    let id = String(path.split(separator: "/").last ?? "rm-1")
                    return (200, Self.jsonData(DemoFixtures.roadmapDetail(for: id)))
                }
                return (200, Self.mutatedOK(itemId: "rm-2"))
            }
        }
        let serverA = stub()
        let serverB = stub()
        let (clientA, portA) = Self.makeClient(server: serverA)
        let (clientB, portB) = Self.makeClient(server: serverB)
        let controller = RoadmapController()
        controller.configure(client: clientA, isDemo: false, viewerName: "alex", originURL: "http://127.0.0.1:\(portA)")
        await controller.reloadBoard()
        #expect(controller.handleKey(RoadmapKeyInput(key: "j")) == .action(.moveDown))
        #expect(controller.activeTargetItemId != nil)

        // Press "assign to me" in A, then switch to B before the queued action gets to run.
        #expect(controller.handleKey(RoadmapKeyInput(key: "i")) == .action(.assignMe))
        controller.configure(client: clientB, isDemo: false, viewerName: "dana", originURL: "http://127.0.0.1:\(portB)")
        try await Task.sleep(for: .milliseconds(200))
        #expect(serverB.writeCount() == 0)
        #expect(serverA.writeCount() == 0)
    }

    @Test("Native AppKit NSEvent key dispatch drives Roadmap and Decide Deck monitors and yields to text inputs")
    func nativeAppKitKeyEventDispatch() async throws {
        let server = UITestStubServer { method, path, _, _ in
            if method == "GET" && path == "/engine/roadmap" {
                return (200, Self.jsonData(DemoFixtures.roadmapBoard))
            }
            if method == "GET" && path == "/engine/roadmap/items/rm-1" {
                return (200, Self.jsonData(DemoFixtures.roadmapDetail(for: "rm-1")))
            }
            if method == "GET" && path == "/engine/roadmap/items/rm-2" {
                return (200, Self.jsonData(DemoFixtures.roadmapDetail(for: "rm-2")))
            }
            return (200, Self.mutatedOK(itemId: "rm-2"))
        }
        let (client, port) = Self.makeClient(server: server)

        let window = NSWindow(
            contentRect: NSRect(x: 0, y: 0, width: 960, height: 680),
            styleMask: [.titled, .closable],
            backing: .buffered,
            defer: false
        )

        let roadmap = RoadmapController()
        roadmap.configure(client: client, isDemo: false, viewerName: "alex", originURL: "http://127.0.0.1:\(port)")
        await roadmap.reloadBoard()
        await roadmap.openItem("rm-1")

        let keyDown: (String, UInt16, NSEvent.ModifierFlags) -> NSEvent = { chars, code, flags in
            NSEvent.keyEvent(
                with: .keyDown,
                location: .zero,
                modifierFlags: flags,
                timestamp: 0,
                windowNumber: window.windowNumber,
                context: nil,
                characters: chars,
                charactersIgnoringModifiers: chars,
                isARepeat: false,
                keyCode: code
            )!
        }

        // Dispatch real AppKit NSEvents: j -> i -> Cmd+B
        let handledJ = RoadmapKeyMonitorView.Coordinator.dispatch(
            event: keyDown("j", 38, []),
            hostWindow: window,
            onKey: { roadmap.handleKey($0) != .unhandled },
            onUndo: { roadmap.undoCoordinator.undo() },
            onRedo: { roadmap.undoCoordinator.redo() }
        )
        #expect(handledJ == true)
        #expect(roadmap.focusedItemId == "rm-2")

        let handledI = RoadmapKeyMonitorView.Coordinator.dispatch(
            event: keyDown("i", 34, []),
            hostWindow: window,
            onKey: { roadmap.handleKey($0) != .unhandled },
            onUndo: { roadmap.undoCoordinator.undo() },
            onRedo: { roadmap.undoCoordinator.redo() }
        )
        #expect(handledI == true)
        try await Self.waitUntil { server.hasRequest(method: "PATCH", path: "/engine/roadmap/items/rm-2", bodyContains: "\"alex\"") }
        #expect(server.hasRequest(method: "PATCH", path: "/engine/roadmap/items/rm-2", bodyContains: "\"alex\""))

        let handledCmdB = RoadmapKeyMonitorView.Coordinator.dispatch(
            event: keyDown("b", 11, [.command]),
            hostWindow: window,
            onKey: { roadmap.handleKey($0) != .unhandled },
            onUndo: { roadmap.undoCoordinator.undo() },
            onRedo: { roadmap.undoCoordinator.redo() }
        )
        #expect(handledCmdB == true)
        #expect(roadmap.layout == .list)

        // When an NSTextField is first responder, native key monitor MUST NOT intercept typing.
        let textField = NSTextField(frame: NSRect(x: 0, y: 0, width: 120, height: 24))
        window.contentView?.addSubview(textField)
        window.makeFirstResponder(textField)
        let stolenWhileEditing = RoadmapKeyMonitorView.Coordinator.dispatch(
            event: keyDown("j", 38, []),
            hostWindow: window,
            onKey: { roadmap.handleKey($0) != .unhandled },
            onUndo: { roadmap.undoCoordinator.undo() },
            onRedo: { roadmap.undoCoordinator.redo() }
        )
        #expect(stolenWhileEditing == false)

        // Reset firstResponder and verify DecideDeckKeyMonitorView native NSEvent dispatch (Right arrow -> Cmd+Z).
        window.makeFirstResponder(nil)
        let suiteName = "com.toolroll.tests.deckkeys.\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: suiteName)!
        defer { defaults.removePersistentDomain(forName: suiteName) }
        let decide = DecideDeckController(defaults: defaults)
        decide.configure(client: nil, isDemo: true)
        decide.jumpTo(index: 1)

        let handledRight = DecideDeckKeyMonitorView.Coordinator.dispatch(
            event: keyDown("", 124, []),
            hostWindow: window,
            onLeft: { _ = decide.triggerSwipe(.left, autoFlush: false) },
            onRight: { _ = decide.triggerSwipe(.right, autoFlush: false) },
            onUp: { _ = decide.triggerSwipe(.up, autoFlush: false) },
            onPrev: { decide.stepPrevious() },
            onNext: { decide.stepNext() },
            onUndo: { decide.undoHeldCommit() }
        )
        #expect(handledRight == true)
        #expect(decide.pendingCommits.count == 1)

        let handledUndo = DecideDeckKeyMonitorView.Coordinator.dispatch(
            event: keyDown("z", 6, [.command]),
            hostWindow: window,
            onLeft: { _ = decide.triggerSwipe(.left, autoFlush: false) },
            onRight: { _ = decide.triggerSwipe(.right, autoFlush: false) },
            onUp: { _ = decide.triggerSwipe(.up, autoFlush: false) },
            onPrev: { decide.stepPrevious() },
            onNext: { decide.stepNext() },
            onUndo: { decide.undoHeldCommit() }
        )
        #expect(handledUndo == true)
        #expect(decide.pendingCommits.isEmpty)
        #expect(decide.currentCard?.id == "roadmap:rm-1")
    }
}
