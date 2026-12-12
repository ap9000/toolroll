import Foundation
import Testing
import WebKit
@testable import ToolrollCore

@Suite("Static Canvas targets")
struct CanvasStaticCaptureTests {
    private func fixture(_ body: (URL, URL, URL) throws -> Void) throws {
        let tmp = try #require(CanvasStaticCapture.canonical(FileManager.default.temporaryDirectory.path))
        let root = URL(fileURLWithPath: tmp).appendingPathComponent(UUID().uuidString)
        let home = root.appendingPathComponent("home")
        let project = root.appendingPathComponent("project")
        let page = project.appendingPathComponent("dist/work.html")
        defer { try? FileManager.default.removeItem(at: root) }
        try FileManager.default.createDirectory(at: home, withIntermediateDirectories: true)
        try FileManager.default.createDirectory(at: page.deletingLastPathComponent(), withIntermediateDirectories: true)
        try Data("<h1>Work</h1>".utf8).write(to: page)
        try body(home, project, page)
    }

    @Test("A repository cannot nominate a local service or a script for capture")
    func ignoresPackageMetadata() throws {
        try fixture { home, project, _ in
            let json = #"{"scripts":{"dev":"vite --port 4180"}}"#
            try Data(json.utf8).write(to: project.appendingPathComponent("package.json"))
            #expect(CanvasStaticCapture.load(project: project.path, home: home) == nil)
        }
    }

    @Test("Approval binds the project, bytes, route and renderer, and can be withdrawn")
    func approval() throws {
        try fixture { home, project, page in
            let target = try CanvasStaticCapture(project: project.path, files: [page], home: home)
            try target.approve()
            let saved = try #require(CanvasStaticCapture.load(project: project.path, home: home))
            #expect(saved.digest == target.digest)
            #expect(saved.pages.map(\.path) == ["/work"])
            #expect(saved.pages.first?.html == "<h1>Work</h1>")
            #expect(CanvasStaticCapture.load(project: home.path, home: home) == nil)
            let folder = home.appendingPathComponent(".config/toolroll/canvas")
            let file = try #require(FileManager.default.contentsOfDirectory(at: folder, includingPropertiesForKeys: nil).first)
            let json = try String(contentsOf: file, encoding: .utf8)
            try Data(json.replacingOccurrences(of: "390x844", with: "100x100").utf8).write(to: file)
            #expect(CanvasStaticCapture.load(project: project.path, home: home) == nil)
            try target.approve()
            try CanvasStaticCapture.revoke(project: project.path, digest: saved.digest, home: home)
            #expect(CanvasStaticCapture.load(project: project.path, home: home) == nil)
        }
    }

    @Test("A change during confirmation or after approval stops capture")
    func changedFile() throws {
        try fixture { home, project, page in
            let target = try CanvasStaticCapture(project: project.path, files: [page], home: home)
            try target.approve()
            try Data("different".utf8).write(to: page)
            #expect(throws: CanvasStaticCapture.Problem.changed) { try target.approve() }
            #expect(CanvasStaticCapture.load(project: project.path, home: home) == nil)
            try CanvasStaticCapture.revoke(project: project.path, digest: target.digest, home: home)
            try Data("<h1>Work</h1>".utf8).write(to: page)
            #expect(CanvasStaticCapture.load(project: project.path, home: home) == nil)
        }
    }

    @Test("No console, external destinations or redirects", arguments: [
        "<meta http-equiv='refresh' content='0;url=http://localhost:4180'>",
        "<script>location='http://169.254.169.254/'</script>",
        "<iframe src='http://127.0.0.1:8080'></iframe>",
        "<link rel='preconnect' href='//localhost:6108'>"
    ])
    func redirects(_ html: String) throws {
        try fixture { home, project, page in
            try Data(html.utf8).write(to: page)
            #expect(throws: CanvasStaticCapture.Problem.document) {
                try CanvasStaticCapture(project: project.path, files: [page], home: home)
            }
        }
    }

    @Test("A pending capture or removal does not apply to a new approval")
    func replaced() throws {
        try fixture { home, project, page in
            let first = try CanvasStaticCapture(project: project.path, files: [page], home: home)
            try first.approve()
            try Data("other".utf8).write(to: page)
            let other = try CanvasStaticCapture(project: project.path, files: [page], home: home)
            try other.approve()
            #expect(CanvasStaticCapture.load(project: project.path, home: home, matching: first.digest) == nil)
            #expect(throws: CanvasStaticCapture.Problem.changed) {
                try CanvasStaticCapture.revoke(project: project.path, digest: first.digest, home: home)
            }
            #expect(CanvasStaticCapture.savedDigest(project: project.path, home: home) == other.digest)
        }
    }

    @Test("The offline filter compiles in WebKit")
    @MainActor func offlineFilter() async throws {
        let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        try FileManager.default.createDirectory(at: root, withIntermediateDirectories: false)
        defer { try? FileManager.default.removeItem(at: root) }
        let store = try #require(WKContentRuleListStore(url: root))
        let list = try await store.compileContentRuleList(forIdentifier: "Offline", encodedContentRuleList: CanvasStaticCapture.contentRules)
        #expect(list != nil)
    }

    @Test("A changed target still shows the last saved screen for this viewport")
    func savedScreen() throws {
        try fixture { home, project, _ in
            let old = home.appendingPathComponent("s-000000000001-o0")
            let next = home.appendingPathComponent("s-000000000002-o0123456789ab")
            let name = "work-desktop.png"
            try FileManager.default.createDirectory(at: old, withIntermediateDirectories: false)
            let saved = old.appendingPathComponent(name)
            try Data(AppSurfaceStorage.pngMagic).write(to: saved)
            #expect(YouiCanvasStorage.savedTile(at: next.appendingPathComponent(name))?.path == saved.path)
            #expect(YouiCanvasStorage.savedTile(at: next.appendingPathComponent("work-mobile.png")) == nil)
            try FileManager.default.removeItem(at: old)
            try Data(AppSurfaceStorage.pngMagic).write(to: project.appendingPathComponent(name))
            try FileManager.default.createSymbolicLink(at: old, withDestinationURL: project)
            #expect(YouiCanvasStorage.savedTile(at: next.appendingPathComponent(name)) == nil)
        }
    }

    @Test("Neither a sibling with the same prefix nor a redirected subfolder is part of the project")
    func links() throws {
        try fixture { home, project, page in
            let other = URL(fileURLWithPath: project.path + "-other")
            try FileManager.default.moveItem(at: page.deletingLastPathComponent(), to: other)
            try FileManager.default.createSymbolicLink(at: page.deletingLastPathComponent(), withDestinationURL: other)
            for url in [page, other.appendingPathComponent("work.html")] {
                #expect(throws: (any Error).self) { try CanvasStaticCapture(project: project.path, files: [url], home: home) }
            }
        }
    }
}

extension CanvasStaticCaptureTests {
    @Test("Only the in-memory document can load, never a redirect, frame or link", arguments: [
        "http://localhost:4180", "http://127.0.0.1:3010", "http://169.254.169.254", "file:///tmp/example", "about:blank#outside"
    ])
    func navigation(_ url: String) {
        #expect(!CanvasStaticCapture.permitsNavigation(URL(string: url), mainFrame: true))
        #expect(!CanvasStaticCapture.permitsNavigation(URL(string: "about:blank"), mainFrame: false))
        #expect(CanvasStaticCapture.permitsNavigation(URL(string: "about:blank"), mainFrame: true))
    }
}

extension CanvasStaticCaptureTests {
    @Test("Approval covers the script, folder, port and pages together and replaces static access")
    func liveApproval() throws {
        try fixture { home, project, page in
            for file in ["server.js", "dist/server.js"] {
                try Data().write(to: project.appendingPathComponent(file))
            }
            let bin = project.appendingPathComponent("node_modules/.bin/vite")
            try FileManager.default.createDirectory(at: bin.deletingLastPathComponent(), withIntermediateDirectories: true)
            try FileManager.default.createSymbolicLink(at: bin, withDestinationURL: project.appendingPathComponent("server.js"))
            let pkg = project.appendingPathComponent("package.json")
            try Data(#"{"scripts":{"dev":"vite"}}"#.utf8).write(to: pkg)
            let staticPage = try CanvasStaticCapture(project: project.path, files: [page], home: home)
            try staticPage.approve()
            func server(_ port: Int = 5173, folder: String = ".", command: String = "npm run dev") throws -> CanvasServerCapture {
                try CanvasServerCapture(project: project.path, folder: folder, command: command, port: port,
                                        routes: ["/", "/work"], consolePort: 4180, home: home)
            }
            let target = try server()
            #expect(target.launch == "node \(project.path)/server.js --host 127.0.0.1 --port 5173 --strictPort")
            try target.approve()
            #expect(CanvasStaticCapture.load(project: project.path, home: home) == nil)
            #expect(CanvasServerCapture.load(project: project.path, consolePort: 4180, home: home)?.digest == target.digest)
            #expect(try server(5174).digest != target.digest)
            #expect(try server(command: "node server.js").digest != target.digest)
            #expect(try server(folder: "dist", command: "node server.js").digest != server(command: "node server.js").digest)
            #expect(throws: (any Error).self) { try server(4180) }
            #expect(throws: (any Error).self) { try server(folder: "..", command: "node server.js") }
            try FileManager.default.removeItem(at: bin)
            try FileManager.default.createSymbolicLink(at: bin, withDestinationURL: project.appendingPathComponent("dist/server.js"))
            #expect(throws: (any Error).self) { try target.approve() }
            #expect(CanvasServerCapture.load(project: project.path, consolePort: 4180, home: home) == nil)
            try FileManager.default.removeItem(at: bin)
            try FileManager.default.createSymbolicLink(at: bin, withDestinationURL: project.appendingPathComponent("server.js"))
            try Data(#"{"scripts":{"dev":"node changed.js"}}"#.utf8).write(to: pkg)
            #expect(throws: (any Error).self) { try target.approve() }
            #expect(CanvasServerCapture.load(project: project.path, consolePort: 4180, home: home) == nil)
            try staticPage.approve()
            #expect(CanvasStaticCapture.load(project: project.path, home: home)?.digest == staticPage.digest)
        }
    }
}

extension CanvasStaticCaptureTests {
    @Test("The local Mac sends the reviewed digest and session proofs, then polls the same project")
    func canvasWebClient() async throws {
        let server = StubServer { _, _ in .json(200, #"{"state":"running","digest":"approved"}"#) }
        let port = StubRegistry.register(server)
        let client = ToolrollClient(localSession: .stub(port: port), session: StubURLProtocol.session())
        let project = "/test/design + app"
        let launch = try await client.canvasWebStatus(project: project, start: "approved")
        #expect(launch.state == "running")
        _ = try await client.canvasWebStatus(project: project)
        let posts = server.requests
        try #require(posts.count == 2)
        #expect(posts[0].method == "POST")
        #expect(posts[0].path == "/engine/canvas/capture")
        #expect(posts[0].header("x-toolroll-key") == "key-1")
        #expect(posts[0].header("Cookie") == "tr_s=old")
        let fields = try JSONDecoder().decode([String: String].self, from: Data(posts[0].body.utf8))
        #expect(fields == ["repo": project, "csrf": "csrf-1", "digest": "approved"])
        #expect(posts[1].path == "/engine/canvas/status")
        #expect(posts[1].query?.removingPercentEncoding == "repo=" + project)
        #expect(posts[1].query?.contains("+") == false)
    }
}
