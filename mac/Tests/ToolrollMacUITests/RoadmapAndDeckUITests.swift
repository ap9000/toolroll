import AppKit
import Foundation
import SwiftUI
import Testing
import ToolrollCore
import ToolrollRoadmapUI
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
}
