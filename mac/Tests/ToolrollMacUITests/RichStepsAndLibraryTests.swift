import AppKit
import Foundation
import SwiftUI
import Testing
import ToolrollCore
import ToolrollShared
import ToolrollSharedUI
@testable import ToolrollApp

@MainActor
struct RichStepsAndLibraryTests {
    private static func sampleStepItems() -> [ConversationItem] {
        let base = Date(timeIntervalSince1970: 1_900_000_000)
        func ts(_ offset: TimeInterval) -> String { base.addingTimeInterval(offset).ISO8601Format() }
        let why = "Close the missing proof from build 31"
        return [
            .step(key: "s1", at: ts(0), run: 31, tool: "command",
                  target: "python3 - <<'PY'\nprint('check')\nPY",
                  why: why, endedAt: ts(2), ok: true),
            .step(key: "s2", at: ts(2), run: 31, tool: "command",
                  target: "npm ci --no-audit --no-fund && npm run build > evidence/revision-baseline-build.txt 2>&1",
                  why: why, endedAt: ts(6), ok: true),
            .step(key: "s3", at: ts(6), run: 31, tool: "command",
                  target: "cat docs/art/style-bible.md docs/art/art-direction.md && sed -n '1,240p' src/ui/CombatScreen.tsx && sed -n '1,220p' src/ui/MapScreen.tsx",
                  why: why, endedAt: ts(8), ok: true),
            .step(key: "s4", at: ts(8), run: 31, tool: "command",
                  target: "cat src/state/store.ts src/ui/App.tsx src/ui/RosterPanel.tsx && sed -n '240,400p' src/ui/CombatScreen.tsx && cat src/ui/styles.css",
                  why: why, endedAt: ts(10), ok: true),
            .step(key: "s5", at: ts(10), run: 31, tool: "command",
                  target: "rg --files -g 'AGENTS.md' -g 'DESIGN.md' 2>/dev/null; git diff --stat 829724bd -- src docs; cat .gitignore",
                  why: why, endedAt: ts(11), ok: true),
        ]
    }

    private static func sampleStepsGroup() -> TaskChatSteps {
        let chat = TaskChat(.init(task: "t-mayhem", root: "t-mayhem", items: sampleStepItems()))
        for row in chat.rows() {
            if case .steps(let group) = row { return group }
        }
        fatalError("Expected grouped steps")
    }

    @Test("TaskChatPane command fold-out opens and collapses back inside Equatable history")
    func foldOutOpensAndCollapses() async throws {
        let store = WorkbenchStore(demoMode: true)
        let steps = Array(Self.sampleStepItems().prefix(3))
        let base = Date(timeIntervalSince1970: 1_900_000_012).ISO8601Format()
        let chat = TaskChat(.init(task: "t-mayhem", root: "t-mayhem", items: steps + [
            .agent(key: "a1", at: base, run: 31, text: "Dependencies and production build passed."),
        ]))
        let session = TaskChatSession()
        session.take(chat)
        let screen = Screen(
            ScrollViewReader { proxy in
                ScrollView {
                    TaskChatPane(store: store, session: session, elsewhere: .init(), proxy: proxy, decision: nil)
                        .padding(16)
                }
            }
            .frame(width: 680, height: 520)
        )
        defer { screen.close() }

        let header = "Ran 1 command, built, read 4 files"
        func waitFor(_ label: String, _ check: () -> Bool) async throws {
            let end = ContinuousClock.now + .seconds(5)
            while ContinuousClock.now < end {
                if check() { return }
                await Task.yield()
            }
            try #require(Bool(false), "Timed out waiting for \(label)")
        }

        try await waitFor("collapsed header") { screen.exposes(header) && !screen.exposes("CombatScreen.tsx") }
        #expect(screen.press(header))
        try await waitFor("expanded rich step chips") {
            screen.exposes("CombatScreen.tsx") && screen.exposes("Close the missing proof from build 31")
        }
        #expect(screen.press(header))
        try await waitFor("collapsed again") { !screen.exposes("CombatScreen.tsx") }
    }

    @Test("Capture visual evidence when TOOLROLL_VISUAL_EVIDENCE is set",
          .enabled(if: ProcessInfo.processInfo.environment["TOOLROLL_VISUAL_EVIDENCE"] != nil))
    func captureVisualEvidence() throws {
        guard let outDir = ProcessInfo.processInfo.environment["TOOLROLL_VISUAL_EVIDENCE"], !outDir.isEmpty else { return }
        let dirURL = URL(fileURLWithPath: outDir, isDirectory: true)
        try FileManager.default.createDirectory(at: dirURL, withIntermediateDirectories: true)

        let group = Self.sampleStepsGroup()
        func render(_ view: some View, width: CGFloat, height: CGFloat, scheme: ColorScheme, file: String) throws {
            let appearance: NSAppearance? = scheme == .dark ? NSAppearance(named: .darkAqua) : NSAppearance(named: .aqua)
            let wrapped = view
                .frame(width: width, height: height, alignment: .topLeading)
                .environment(\.colorScheme, scheme)
                .environment(\.toolrollThemedSurfaces, true)
            let window = NSWindow(
                contentRect: NSRect(x: 0, y: 0, width: width, height: height),
                styleMask: [.borderless],
                backing: .buffered,
                defer: false
            )
            window.appearance = appearance
            let host = NSHostingView(rootView: wrapped)
            host.appearance = appearance
            host.frame = NSRect(x: 0, y: 0, width: width, height: height)
            window.contentView = host
            window.layoutIfNeeded()
            host.layoutSubtreeIfNeeded()
            guard let rep = host.bitmapImageRepForCachingDisplay(in: host.bounds) else {
                Issue.record("Missing bitmap rep for \(file)")
                return
            }
            host.cacheDisplay(in: host.bounds, to: rep)
            guard let data = rep.representation(using: .png, properties: [:]) else {
                Issue.record("Failed to encode PNG for \(file)")
                return
            }
            try data.write(to: dirURL.appendingPathComponent(file))
        }

        let stepsShowcase = VStack(alignment: .leading, spacing: 14) {
            TaskStepsDisclosureRow(group: group, compactTouch: false, initiallyExpanded: false)
            Divider()
            TaskStepsDisclosureRow(group: group, compactTouch: false, initiallyExpanded: true)
        }
        .padding(20)
        .background(ToolrollPalette.ground)

        try render(stepsShowcase, width: 700, height: 420, scheme: .dark, file: "steps-dark.png")
        try render(stepsShowcase, width: 700, height: 420, scheme: .light, file: "steps-light.png")

        let emptyLibrary = VStack(spacing: 0) {
            HStack(spacing: 10) {
                Image(systemName: "xmark")
                    .font(.system(size: 12, weight: .semibold))
                    .foregroundStyle(ToolrollPalette.muted)
                    .frame(width: 26, height: 26)
                    .background(ToolrollPalette.raised, in: RoundedRectangle(cornerRadius: DesignTokens.radiusSm, style: .continuous))
                Text("Library")
                    .font(.system(size: 14, weight: .semibold))
                    .foregroundStyle(ToolrollPalette.ink)
                Text("alekseypelletier.com")
                    .font(.system(size: 11.5, weight: .medium))
                    .foregroundStyle(ToolrollPalette.muted)
                    .padding(.horizontal, 8)
                    .padding(.vertical, 3)
                    .background(ToolrollPalette.raised, in: Capsule())
                Spacer()
            }
            .padding(.horizontal, 16)
            .padding(.vertical, 12)
            .background(ToolrollPalette.paper)
            HairlineDivider()
            VStack(spacing: 10) {
                Image(systemName: "doc.text")
                    .font(.system(size: 24, weight: .light))
                    .foregroundStyle(ToolrollPalette.muted)
                    .frame(width: 48, height: 48)
                    .background(ToolrollPalette.raised, in: RoundedRectangle(cornerRadius: DesignTokens.Radius.card, style: .continuous))
                Text("No pages yet")
                    .font(.system(size: 14, weight: .semibold))
                    .foregroundStyle(ToolrollPalette.ink)
                Text("Create a page in Canvas to keep notes, specs, and screens here.")
                    .font(.system(size: 12.5))
                    .foregroundStyle(ToolrollPalette.muted)
                    .multilineTextAlignment(.center)
                    .frame(maxWidth: 320)
                Button("New page") {}
                    .buttonStyle(.borderedProminent)
                    .controlSize(.small)
                    .padding(.top, 4)
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity)
            .padding(24)
        }
        .background(ToolrollPalette.ground)

        try render(emptyLibrary, width: 640, height: 460, scheme: .dark, file: "library-dark.png")
        try render(emptyLibrary, width: 640, height: 460, scheme: .light, file: "library-light.png")
    }

    @Test("Reopen auto-start backs off exponentially and caps silent retries")
    func reopenAutoStartBackoff() {
        let store = WorkbenchStore(demoMode: false)
        let t0 = Date(timeIntervalSince1970: 1_900_000_000)
        #expect(store.canSilentAutoStartOnReopen(now: t0))
        store.recordSilentAutoStartFailure(now: t0)
        #expect(!store.canSilentAutoStartOnReopen(now: t0.addingTimeInterval(4)))
        #expect(store.canSilentAutoStartOnReopen(now: t0.addingTimeInterval(5)))
        store.recordSilentAutoStartFailure(now: t0.addingTimeInterval(5))
        #expect(!store.canSilentAutoStartOnReopen(now: t0.addingTimeInterval(14)))
        #expect(store.canSilentAutoStartOnReopen(now: t0.addingTimeInterval(15)))
        for step in 2..<5 {
            store.recordSilentAutoStartFailure(now: t0.addingTimeInterval(Double(step * 60)))
        }
        #expect(!store.canSilentAutoStartOnReopen(now: t0.addingTimeInterval(10_000)))
    }

    @Test("Background-service handoff and first-password reconnect use discovery only")
    func backgroundServiceHandoffUsesDiscoveryOnly() throws {
        let fileURL = URL(fileURLWithPath: #filePath)
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .appendingPathComponent("Sources/ToolrollApp/WorkbenchStore.swift")
        let source = try String(contentsOf: fileURL, encoding: .utf8)
        let bgStart = try #require(source.range(of: "public func setBackgroundServiceEnabled("))
        let bgSlice = String(source[bgStart.lowerBound...].prefix(2200))
        #expect(bgSlice.contains("connectToLocalConsoleIfAvailable(silent: true, autoStart: false)"))
        #expect(bgSlice.contains("LocalDaemonBootstrapper.terminateTrackedChild()"))
        let pwStart = try #require(source.range(of: "public func setFirstPassword("))
        let pwSlice = String(source[pwStart.lowerBound...].prefix(1800))
        #expect(pwSlice.contains("connectToLocalConsoleIfAvailable(silent: true, autoStart: false)"))
    }

    @Test("Quitting with running tasks reports stop errors and succeeds once stopped")
    func quitWithRunningTasksReportsErrorsAndSuccess() async throws {
        let failingStore = WorkbenchStore(demoMode: false)
        failingStore.isLocalSession = true
        failingStore.workRowsResponse = WorkRowsResponse(rows: [
            WorkRow(id: "t-live", title: "Polish visuals", status: .running, word: "Building")
        ])
        #expect(failingStore.runningTaskCount == 1)
        #expect(failingStore.hasActiveLocalWork)
        let disconnectedResult = await failingStore.stopAllRunningWorkAndWait()
        #expect(!disconnectedResult.ok)
        #expect(disconnectedResult.message?.isEmpty == false)

        final class QuitStopStub: URLProtocol, @unchecked Sendable {
            nonisolated(unsafe) static var shouldFailStop = false
            nonisolated(unsafe) static var stopped = false

            override class func canInit(with request: URLRequest) -> Bool { true }
            override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }

            override func startLoading() {
                guard let url = request.url else { return }
                let path = url.path
                let status: Int
                let body: String
                if path == "/t/t-live/steps" {
                    status = 200
                    body = #"{"version":1,"task":{"id":"t-live","title":"Polish visuals","state":"running"},"liveRun":7,"cards":[]}"#
                } else if path == "/t/t-live/stop" {
                    if Self.shouldFailStop {
                        status = 500
                        body = #"{"error":"agent busy"}"#
                    } else {
                        Self.stopped = true
                        status = 200
                        body = #"{"ok":true,"said":"Stopped."}"#
                    }
                } else if path == "/work/rows" {
                    status = 200
                    body = Self.stopped
                        ? #"{"rows":[]}"#
                        : #"{"rows":[{"id":"t-live","title":"Polish visuals","status":"running","word":"Building"}]}"#
                } else {
                    status = 200
                    body = #"{"ok":true}"#
                }
                let response = HTTPURLResponse(
                    url: url,
                    statusCode: status,
                    httpVersion: "HTTP/1.1",
                    headerFields: ["Content-Type": "application/json"]
                )!
                client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
                client?.urlProtocol(self, didLoad: Data(body.utf8))
                client?.urlProtocolDidFinishLoading(self)
            }

            override func stopLoading() {}
        }

        let config = URLSessionConfiguration.ephemeral
        config.protocolClasses = [QuitStopStub.self]
        let stubClient = ToolrollClient(
            localSession: LocalSessionCredentials(
                origin: "http://127.0.0.1:4180",
                account: "alex",
                cookieHeader: "tr_s=test",
                csrf: "csrf",
                key: "key",
                epoch: "epoch",
                databasePath: "/tmp/test.db",
                passwordSet: false
            ),
            session: URLSession(configuration: config)
        )

        let store = WorkbenchStore(demoMode: false)
        store.activeProfile = ConnectionProfile(name: "local", origin: "http://127.0.0.1:4180", account: "alex", token: "", label: "Local", isDemo: false)
        store.isLocalSession = true
        store.client = stubClient
        let runningRow = WorkRow(id: "t-live", title: "Polish visuals", status: .running, word: "Building")
        store.workRowsResponse = WorkRowsResponse(rows: [runningRow])

        store.prepareStopAndArchive(runningRow, from: store.sender)
        #expect(store.pendingCancel?.taskId == "t-live")
        #expect(store.pendingCancel?.stopLiveRun == true)
        #expect(store.pendingCancel?.alsoArchive == true)

        QuitStopStub.shouldFailStop = false
        QuitStopStub.stopped = false
        let stoppedResult = await store.stopAllRunningWorkAndWait()
        #expect(stoppedResult.ok)
        #expect(store.runningTaskCount == 0)
    }
}
