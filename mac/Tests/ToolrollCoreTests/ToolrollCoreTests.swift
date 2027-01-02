import CoreGraphics
import Foundation
import SQLite3
import Testing
@testable import ToolrollCore

@Suite("ToolrollCore")
struct ToolrollCoreTests {

    @Test("Today's spend preserves estimates and positive amounts below one cent")
    func todaySpend() throws {
        let summary = try JSONDecoder().decode(SpendSummary.self, from: Data(#"{"todayUsd":0.0049,"estimated":true}"#.utf8))
        #expect(summary.todayLabel == "Estimated <$0.01 today")
        #expect(SpendSummary(todayUsd: 0.0001).todayLabel == "<$0.01 today")
        #expect(SpendSummary(todayUsd: 0.60, estimated: true).todayLabel == "Estimated $0.60 today")
        #expect(SpendSummary(todayUsd: 0).todayLabel == nil)
    }

    @Test("Decodes snake_case and camelCase Toolroll Engine payloads")
    func decodesEnginePayloads() throws {
        let rowsJson = """
        {
          "version": 1,
          "project": null,
          "project_name": "All projects",
          "needs_count": 2,
          "room": "home",
          "spend": { "todayUsd": 3.45, "planPercent": 28 },
          "rows": [
            {
              "id": "t-1",
              "title": "Fix lease handoff",
              "href": "/t/t-1",
              "project": "toolroll",
              "age": "3m",
              "status": "needs",
              "word": "Needs you",
              "ask": "Approve plan r2",
              "group": "needs",
              "rank": 1
            }
          ]
        }
        """
        let decoded = try JSONDecoder().decode(WorkRowsResponse.self, from: Data(rowsJson.utf8))
        #expect(decoded.needsCount == 2)
        #expect(decoded.projectName == "All projects")
        #expect(decoded.rows.count == 1)
        #expect(decoded.rows[0].status == .needs)
        #expect(decoded.spend?.todayUsd == 3.45)

        let candsJson = """
        {
          "ok": true,
          "taskId": "t-1",
          "currentBaseCommit": "1ed67ca1",
          "candidates": [
            {
              "id": "cand-1234abcd",
              "author": "alex",
              "createdAt": "2026-11-21T18:00:00Z",
              "files": ["src/handoff-cli.ts"],
              "note": "Add handoff status",
              "stale": false,
              "promotedAt": "2026-11-21T18:02:00Z",
              "promotedBy": "alex",
              "runId": 9,
              "branch": "tr/t-1/c-1234",
              "headCommit": "abcd1234",
              "checkStatus": "passed",
              "liveCheckState": "passed",
              "publication": { "id": 7, "state": "intended", "prNumber": 488, "prUrl": "https://github.com/ap9000/toolroll/pull/488" },
              "canOpenPr": false
            }
          ]
        }
        """
        let cands = try JSONDecoder().decode(CandidatesListResponse.self, from: Data(candsJson.utf8))
        #expect(cands.candidates.count == 1)
        #expect(cands.candidates[0].runId == 9)
        #expect(cands.candidates[0].publication?.prNumber == 488)
        #expect(cands.candidates[0].canOpenPr == false)
    }

    @Test("Normalizes HTTPS and loopback HTTP origins and refuses remote plaintext HTTP")
    func originValidation() throws {
        let https = try ToolrollClient.normalizedOrigin("https://toolroll.team.internal/")
        #expect(https.absoluteString == "https://toolroll.team.internal")

        let loopback = try ToolrollClient.normalizedOrigin("http://127.0.0.1:4141/")
        #expect(loopback.absoluteString == "http://127.0.0.1:4141")

        #expect(throws: ToolrollClientError.self) {
            _ = try ToolrollClient.normalizedOrigin("http://example.com:4141")
        }
    }

    @Test("SSEParser handles change, turn, and reload frames")
    func sseParserFrames() {
        #expect(SSEParser.parseFrame(event: "change", data: #"{"room":"home"}"#) == .change(room: "home"))
        #expect(SSEParser.parseFrame(event: "turn", data: #"{"room":"task:t-1"}"#) == .turn(room: "task:t-1"))
        #expect(SSEParser.parseFrame(event: "reload", data: "") == .reload)
        #expect(SSEParser.parseFrame(event: "ping", data: "ok") == nil)
    }

    @Test("ProfileStore round-trips profiles with 0600 permissions")
    func profileStoreRoundTrip() throws {
        let tmpDir = FileManager.default.temporaryDirectory
            .appendingPathComponent("toolroll-mac-test-\(UUID().uuidString)", isDirectory: true)
        defer { try? FileManager.default.removeItem(at: tmpDir) }
        let fileURL = tmpDir.appendingPathComponent("profiles.json")
        let store = ProfileStore(fileURL: fileURL)

        let p = ConnectionProfile(
            name: "central",
            origin: "https://toolroll.team.internal",
            account: "alex",
            token: "tr_tok_secret",
            workspaceId: "ws-1",
            recoveryGeneration: "gen-2",
            label: "Central Team"
        )
        try store.save(profile: p, makeActive: true)

        let loaded = store.load()
        #expect(loaded.activeName == "central")
        #expect(loaded.active == p)

        let attrs = try FileManager.default.attributesOfItem(atPath: fileURL.path)
        let perms = (attrs[.posixPermissions] as? NSNumber)?.intValue
        #expect(perms == 0o600)
    }

    @Test("VT100Emulator handles ANSI SGR, CR overwrite, scrollback, and split UTF-8")
    func vt100EmulatorBehavior() {
        var emu = VT100Emulator(cols: 40, rows: 4, maxScrollback: 100)
        emu.feedText("\u{1B}[32m✓\u{1B}[0m ok\r\n")
        emu.feedText("progress 10%\rprogress 100%\r\n")
        emu.feedText("line3\r\nline4\r\nline5")

        let text = emu.plainText()
        #expect(text.contains("✓ ok"))
        #expect(text.contains("progress 100%"))
        #expect(!text.contains("progress 10%"))
        #expect(emu.scrollbackCount >= 1)

        let checkBytes = Array("✓".utf8)
        var utf8Emu = VT100Emulator(cols: 40, rows: 4)
        utf8Emu.feed(Data(checkBytes.prefix(2)))
        utf8Emu.feed(Data(checkBytes.suffix(from: 2)))
        #expect(utf8Emu.plainText().contains("✓"))
    }

    @Test("LiveTerminalSession requires 1-step confirmation before preempting active human Controller")
    @MainActor
    func terminalLeaseTakeoverStateMachine() {
        let session = LiveTerminalSession()
        session.attachDemo(taskId: "t-1", program: "shell", branch: "tr/t-1/live", controller: "sam", me: "alex")

        #expect(session.role == .observer)
        #expect(session.requiresTakeoverConfirm == true)
        #expect(session.takeoverArmed == false)

        let firstResult = session.requestTakeControl()
        #expect(firstResult == false)
        #expect(session.takeoverArmed == true)
        #expect(session.role == .observer)

        let secondResult = session.requestTakeControl()
        #expect(secondResult == true)
        #expect(session.takeoverArmed == false)
        #expect(session.role == .controller)
        #expect(session.controller == "alex")

        session.releaseControl()
        #expect(session.role == .observer)
        #expect(session.controller == nil)
        #expect(session.requiresTakeoverConfirm == false)

        let idleTake = session.requestTakeControl()
        #expect(idleTake == true)
        #expect(session.role == .controller)

        session.applyControlFrame(text: #"{"t":"control","role":"observer","controller":"maya","viewers":["alex","maya"],"epoch":4}"#)
        #expect(session.role == .observer)
        #expect(session.controller == "maya")
        #expect(session.statusNote?.contains("maya") == true)
    }

    @Test("Palette search keeps the action and target when results are grouped by view")
    func commandPaletteFiltering() {
        let task = "t-handoff-rebase"
        let items = CommandPaletteEngine.buildItems(
            rows: DemoFixtures.workRows.rows,
            selectedTaskId: task,
            presence: DemoFixtures.presence,
            candidates: DemoFixtures.candidates(for: task).candidates,
            profiles: [ProfileStore.demoProfile()],
            activeProfileName: "demo",
            terminalControlling: true,
            roadmapCards: DemoFixtures.roadmapCards,
            selectedRoadmapItemId: "rm-1",
            decideDeckEnabled: true
        )
        for group in PaletteGroup.allCases {
            let ordered = CommandPaletteEngine.filter(items: items, query: "", preferredGroups: [group])
            #expect(ordered.first?.group == group)
            #expect(ordered.map(\.id).sorted() == items.map(\.id).sorted())
            let transitions = zip(ordered, ordered.dropFirst()).filter { $0.group != $1.group }
            #expect(transitions.count == PaletteGroup.allCases.count - 1)
        }
        func first(_ query: String) -> PaletteAction? {
            CommandPaletteEngine.filter(items: items, query: query, preferredGroups: [.roadmap]).first?.action
        }
        #expect(first("open pr") == .openCandidatePr(taskId: task, candidateId: "cand-8a2f4b10"))
        #expect(first("apply result") == .promoteCandidate(taskId: task, candidateId: "cand-3d9c1104"))
        #expect(first("promote") == .promoteCandidate(taskId: task, candidateId: "cand-3d9c1104"))
        #expect(first("hand off sam") == .handOff(taskId: task, person: "sam"))
        #expect(first("open terminal") == .openTerminal(taskId: task, program: "shell"))
        #expect(first("webhook retry") == .selectRoadmapItem(itemId: "rm-1"))
        #expect(first("no matching command in this workspace") == nil)
    }

    @Test("Every palette title follows the shared plain words table")
    func palettePlainWords() throws {
        let root = URL(fileURLWithPath: #filePath)
            .deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
        let source = try String(contentsOf: root.appendingPathComponent("src/plain-words.ts"), encoding: .utf8)
        let start = try #require(source.range(of: "export const PLAIN_WORDS: readonly PlainWord[] = ["))
        let end = try #require(source[start.upperBound...].range(of: "];"))
        var patterns: [String] = []
        for line in source[start.upperBound..<end.lowerBound].split(separator: "\n") {
            let row = line.trimmingCharacters(in: .whitespaces)
            if row.isEmpty || row.hasPrefix("//") { continue }
            try #require(row.hasPrefix("row(") && row.hasSuffix("),"))
            let json = "[\(row.dropFirst(4).dropLast(2))]"
            let fields = try JSONDecoder().decode([String].self, from: Data(json.utf8))
            try #require(fields.count == 3)
            patterns.append(fields[1])
        }
        try #require(!patterns.isEmpty)
        patterns.append(#"candidates?|promot(?:e|es|ed|ing)|live|[0-9a-f]{7,}"#)
        let banned = try NSRegularExpression(
            pattern: #"(?<![\w-])(?:\#(patterns.joined(separator: "|")))(?![\w-])|[()]"#, options: .caseInsensitive
        )
        let task = "t-handoff-rebase"
        let items = CommandPaletteEngine.buildItems(
            rows: DemoFixtures.workRows.rows, selectedTaskId: task,
            presence: PresenceSnapshot(accounts: ["worker (claude)"]),
            candidates: DemoFixtures.candidates(for: task).candidates,
            profiles: [ConnectionProfile(name: "operator", origin: "https://example.test", account: "runner", token: "")],
            activeProfileName: nil, terminalControlling: true,
            roadmapCards: DemoFixtures.roadmapCards, selectedRoadmapItemId: "9afc373",
            decideDeckEnabled: true
        )
        for item in items {
            let title = item.title
            #expect(banned.firstMatch(in: title, range: NSRange(title.startIndex..., in: title)) == nil, "\(title)")
        }
    }

    @Test("Live end-to-end check against running Toolroll central server (when TOOLROLL_LIVE_ORIGIN is set)")
    @MainActor
    func liveServerEndToEnd() async throws {
        let env = ProcessInfo.processInfo.environment
        guard let origin = env["TOOLROLL_LIVE_ORIGIN"],
              let token = env["TOOLROLL_LIVE_TOKEN"],
              let taskId = env["TOOLROLL_LIVE_TASK"],
              !origin.isEmpty, !token.isEmpty
        else {
            return
        }

        let profile = ConnectionProfile(
            name: "live-test",
            origin: origin,
            account: env["TOOLROLL_LIVE_ACCOUNT"] ?? "alice",
            token: token,
            workspaceId: env["TOOLROLL_LIVE_WORKSPACE"],
            recoveryGeneration: env["TOOLROLL_LIVE_RECOVERY"]
        )
        let client = ToolrollClient(profile: profile)

        let rows = try await client.fetchWorkRows()
        #expect(rows.rows.contains(where: { $0.id == taskId }))

        let presence = try await client.fetchPresence()
        #expect(!presence.me.isEmpty)

        let steps = try await client.fetchSteps(taskId: taskId)
        #expect(steps.task.id == taskId)

        let cands = try await client.fetchCandidates(taskId: taskId)
        #expect(cands.ok == true)
        if let firstUnpromoted = cands.candidates.first(where: { $0.promotedAt == nil && !$0.stale }) {
            let promoted = try await client.promoteCandidate(taskId: taskId, candidateId: firstUnpromoted.id)
            #expect(promoted.ok == true)
            #expect(promoted.runId != nil)

            let diff = try await client.fetchDiff(taskId: taskId, runId: promoted.runId)
            #expect(diff.task == taskId)
            if let firstFile = diff.files.first {
                let fileHunks = try await client.fetchDiffFile(taskId: taskId, fileIndex: firstFile.fileIndex, runId: diff.run)
                #expect(fileHunks.path == firstFile.path)
            }
        }

        let started = try await client.startOrReuseTerminal(taskId: taskId, program: "shell")
        #expect(started.ok == true)

        let session = LiveTerminalSession()
        await session.attach(
            client: client,
            terminalId: started.id,
            taskId: taskId,
            program: started.program,
            branch: started.branch
        )

        for _ in 0..<40 {
            try await Task.sleep(nanoseconds: 50_000_000)
            if session.isControlling || !session.requiresTakeoverConfirm {
                break
            }
        }
        _ = session.requestTakeControl()
        try await Task.sleep(nanoseconds: 150_000_000)
        session.sendInput("echo MAC_SWIFT_LIVE_OK\r")

        var sawSentinel = false
        for _ in 0..<60 {
            try await Task.sleep(nanoseconds: 50_000_000)
            let joined = session.renderLines.map(\.plainText).joined(separator: "\n")
            if joined.contains("MAC_SWIFT_LIVE_OK") {
                sawSentinel = true
                break
            }
        }
        session.releaseControl()
        session.disconnect(clearOutput: true)
        #expect(sawSentinel == true)
    }

    @Test("Auto-discovers live local Toolroll console via Unix socket and redeems /login/once (when TOOLROLL_TEST_LOCAL_DISCOVER=1)")
    func localConsoleAutoDiscover() async throws {
        guard ProcessInfo.processInfo.environment["TOOLROLL_TEST_LOCAL_DISCOVER"] == "1" else { return }
        let creds = await LocalConsoleConnector.discoverAndConnect()
        #expect(creds != nil)
        guard let creds else { return }
        let client = ToolrollClient(localSession: creds)
        let rows = try await client.fetchWorkRows()
        #expect(rows.version == 1)
        let agents = try await client.fetchAgents()
        #expect(agents.version == 1)
        #expect(!agents.agents.isEmpty)
        let models = try await client.fetchModels()
        #expect(models.version == 1)
    }

    @Test("Live end-to-end Direct Chat create, stop, and instant delete on real APFS clone (when TOOLROLL_TEST_LOCAL_DISCOVER=1)")
    func localConsoleDirectChatDeleteSpeed() async throws {
        guard ProcessInfo.processInfo.environment["TOOLROLL_TEST_LOCAL_DISCOVER"] == "1" else { return }
        let creds = await LocalConsoleConnector.discoverAndConnect()
        #expect(creds != nil)
        guard let creds else { return }
        let client = ToolrollClient(localSession: creds)
        let projects = try await client.fetchProjects()
        let chosenProject = projects.projects.first(where: { $0.name == "my-site" })?.name
            ?? projects.projects.first?.name
        guard let firstProject = chosenProject else { return }

        let started = try await client.startDirectChat(
            project: firstProject,
            prompt: "E2E delete speed verification",
            provider: .claude,
            modelId: "haiku"
        )
        #expect(started.ok == true)
        guard let threadId = started.threadId else { return }

        for _ in 0..<25 {
            let stopped = try await client.stopDirectChat(threadId: threadId)
            if stopped.ok && stopped.said == "Stopped." {
                break
            }
            try await Task.sleep(for: .milliseconds(150))
        }

        let deleteStart = ContinuousClock.now
        let deleted = try await client.deleteDirectChat(threadId: threadId, discard: true, keepBranch: false)
        let elapsed = deleteStart.duration(to: .now)
        let elapsedMs = Double(elapsed.components.seconds) * 1000.0 + Double(elapsed.components.attoseconds) / 1e15
        print("LIVE_E2E_DELETE_MS=\(String(format: "%.1f", elapsedMs)) project=\(firstProject) thread=\(threadId)")

        #expect(deleted.ok == true)
        #expect(elapsedMs < 500.0)

        let listAfter = try await client.fetchDirectChats()
        #expect(!listAfter.threads.contains(where: { $0.id == threadId }))
    }

    @Test("YouiCanvasStorage round-trips youi.request/v1 spatial pins and layouts artboards cleanly")
    func canvasStorageRoundTrip() throws {
        let tmpDir = FileManager.default.temporaryDirectory
            .appendingPathComponent("toolroll-canvas-test-\(UUID().uuidString)", isDirectory: true)
        defer { try? FileManager.default.removeItem(at: tmpDir) }

        let boards = YouiCanvasStorage.layoutArtboards(
            from: [
                YouiScreenEntry(route: "/work", path: "/work"),
                YouiScreenEntry(route: "/chat", path: "/chat"),
            ],
            projectRoot: tmpDir.path,
            columns: 2,
            viewport: .desktop
        )
        #expect(boards.count == 2)
        #expect(boards[1].x > boards[0].x)

        let pin = CanvasPin(
            artboardRoute: "/work",
            artboardPath: "/work",
            xFrac: 0.42,
            yFrac: 0.25,
            kind: .options,
            body: "Explore tighter header spacing",
            author: "alex",
            linkedTaskId: "t-ui-1"
        )
        let written = YouiCanvasStorage.writeYouiRequest(projectRoot: tmpDir.path, projectName: "toolroll", pin: pin)
        #expect(written != nil)

        let loaded = YouiCanvasStorage.loadPins(projectRoot: tmpDir.path)
        #expect(loaded.count == 1)
        #expect(loaded[0].id == pin.id)
        #expect(loaded[0].kind == .options)
        #expect(loaded[0].linkedTaskId == "t-ui-1")
        #expect(abs(loaded[0].xFrac - 0.42) < 0.001)
    }

    @Test("Discovers TanStack routes for saved screens")
    func routeDiscovery() throws {
        let tmpDir = FileManager.default.temporaryDirectory
            .appendingPathComponent("toolroll-routes-test-\(UUID().uuidString)", isDirectory: true)
        defer { try? FileManager.default.removeItem(at: tmpDir) }

        let routesDir = tmpDir.appendingPathComponent("src/routes/work", isDirectory: true)
        try FileManager.default.createDirectory(at: routesDir, withIntermediateDirectories: true)
        try Data("export default {}".utf8).write(to: tmpDir.appendingPathComponent("src/routes/index.tsx"))
        try Data("export default {}".utf8).write(to: tmpDir.appendingPathComponent("src/routes/shelf.tsx"))
        try Data("export default {}".utf8).write(to: tmpDir.appendingPathComponent("src/routes/work/index.tsx"))
        try Data("export default {}".utf8).write(to: tmpDir.appendingPathComponent("src/routes/__root.tsx"))
        try Data("lockfileVersion: 9".utf8).write(to: tmpDir.appendingPathComponent("pnpm-lock.yaml"))
        try Data(#"{"scripts":{"dev":"vite dev --port 3000"}}"#.utf8).write(to: tmpDir.appendingPathComponent("package.json"))

        let discovered = YouiCanvasStorage.discoverRoutes(projectRoot: tmpDir.path)
        #expect(discovered.map(\.path) == ["/", "/shelf", "/work"])
        #expect(discovered.first(where: { $0.path == "/shelf" })?.sourceFile == "src/routes/shelf.tsx")

    }

    @Test("ElementLiveEdit summarizes visual deltas and findSourceFile locates local component source")
    func elementContextAndLiveEditDiff() throws {
        let tmpDir = FileManager.default.temporaryDirectory
            .appendingPathComponent("toolroll-src-lookup-\(UUID().uuidString)", isDirectory: true)
        defer { try? FileManager.default.removeItem(at: tmpDir) }

        let compDir = tmpDir.appendingPathComponent("src/components", isDirectory: true)
        try FileManager.default.createDirectory(at: compDir, withIntermediateDirectories: true)
        let source = """
        export function RetryCard() {
          return (
            <section data-testid="retry-card">
              <h2>Retry scheduled</h2>
            </section>
          );
        }
        """
        try Data(source.utf8).write(to: compDir.appendingPathComponent("RetryCard.tsx"))

        let found = YouiCanvasStorage.findSourceFile(
            projectRoot: tmpDir.path,
            testId: "retry-card",
            textExcerpt: "Retry scheduled",
            selector: "section"
        )
        #expect(found?.file == "src/components/RetryCard.tsx")
        #expect(found?.line == 3)

        let ctx = SelectedElementContext(
            elId: "tr-el-1",
            displayName: "RetryCard",
            tag: "section",
            selector: "[data-testid=\"retry-card\"]",
            testId: "retry-card",
            textExcerpt: "Retry scheduled",
            category: .card,
            file: found?.file,
            line: found?.line,
            metrics: ElementStyleMetrics(width: 480, height: 96, padding: 16, gap: 8, fontSize: 14, fontWeight: 500, borderRadius: 8, opacity: 1.0)
        )
        var edit = ElementLiveEdit(from: ctx)
        #expect(!edit.hasChanges)
        edit.editedText = "Retrying shortly"
        edit.padding = 12
        edit.borderRadius = 4
        #expect(edit.hasChanges)
        let formatted = edit.formattedForTask()
        #expect(formatted.contains("RetryCard"))
        #expect(formatted.contains("src/components/RetryCard.tsx:3"))
        #expect(formatted.contains("padding: 16px → 12px"))
        #expect(formatted.contains("border-radius: 8px → 4px"))
        #expect(formatted.contains("Retrying shortly"))
    }

    @Test("CanvasVisualDiff detects identical vs modified pixels and generates heatmap overlay")
    func visualDiffHeatmapAndCheckpoints() throws {
        func makeSolidCGImage(w: Int, h: Int, fillBox: CGRect? = nil) -> CGImage {
            let cs = CGColorSpace(name: CGColorSpace.sRGB)!
            let ctx = CGContext(data: nil, width: w, height: h, bitsPerComponent: 8, bytesPerRow: w * 4, space: cs, bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue)!
            ctx.setFillColor(red: 0.1, green: 0.1, blue: 0.1, alpha: 1.0)
            ctx.fill(CGRect(x: 0, y: 0, width: w, height: h))
            if let box = fillBox {
                ctx.setFillColor(red: 0.95, green: 0.95, blue: 0.95, alpha: 1.0)
                ctx.fill(box)
            }
            return ctx.makeImage()!
        }

        let before = makeSolidCGImage(w: 200, h: 100)
        let same = makeSolidCGImage(w: 200, h: 100)
        let sameDiff = CanvasVisualDiff.compare(before: before, after: same, maxWidth: 200)
        #expect(sameDiff.isIdentical == true)
        #expect(sameDiff.changedPercent == 0.0)

        let after = makeSolidCGImage(w: 200, h: 100, fillBox: CGRect(x: 0, y: 0, width: 100, height: 50))
        let changedDiff = CanvasVisualDiff.compare(before: before, after: after, maxWidth: 200)
        #expect(changedDiff.isIdentical == false)
        #expect(changedDiff.changedPercent > 24.0 && changedDiff.changedPercent < 26.0)
        #expect(changedDiff.heatmapImage != nil)
    }

    @Test("WorkspaceThemeStore parses Lead's tui.toml themes and preserves custom themes on preference updates")
    func workspaceThemeStoreRoundTrip() throws {
        let tmpFile = FileManager.default.temporaryDirectory
            .appendingPathComponent("toolroll-theme-\(UUID().uuidString).toml")
        defer { try? FileManager.default.removeItem(at: tmpFile) }

        let sample = """
        # Lead-created theme
        theme = "neon-night"
        density = "compact"
        list_side = "right"
        show_costs = false

        [mac]
        sidebar_vibrancy = true

        [themes.neon-night]
        base = "dark"
        ground = "#090918"
        paper = "#101027"
        ink = "#e8f4ff"
        selection = "#5fffe1"
        """
        try Data(sample.utf8).write(to: tmpFile)

        let parsed = WorkspaceThemeStore.load(from: tmpFile)
        #expect(parsed.activeTheme == "neon-night")
        #expect(parsed.isCompact == true)
        #expect(parsed.isSidebarOnRight == true)
        #expect(parsed.showCosts == false)
        #expect(parsed.sidebarVibrancy)
        #expect(parsed.effectiveCustomPalette?.paper == "#101027")
        #expect(parsed.effectiveCustomPalette?.selection == "#5fffe1")

        WorkspaceThemeStore.savePreferences(listSide: "left", to: tmpFile)
        let changed = WorkspaceThemeStore.load(from: tmpFile)
        #expect(!changed.isSidebarOnRight)
        #expect(changed.isCompact && !changed.showCosts && changed.sidebarVibrancy)

        WorkspaceThemeStore.savePreferences(theme: "signal", density: "comfortable", listSide: "left", glassChrome: false, to: tmpFile)
        let reloaded = WorkspaceThemeStore.load(from: tmpFile)
        #expect(reloaded.activeTheme == "signal")
        #expect(reloaded.isCompact == false)
        #expect(reloaded.isSidebarOnRight == false)
        #expect(reloaded.glassChrome == false)
        #expect(reloaded.savedThemes["neon-night"]?.paper == "#101027")
    }

    @Test("ApprovalPlanDigest extracts Goal, file deltas (+ Added / - Removed), and tagged Checks cleanly")
    func approvalPlanDigestParsing() {
        let terms = [
            ApprovalTerm(label: "Revision", words: "This revises build #13. One limit changes from that build: files."),
            ApprovalTerm(label: "Changed", words: "files: was only README.md, src/routes/index.tsx, now only README.md, src/routes/index.tsx, node-compile-cache/v26"),
            ApprovalTerm(label: "Goal", words: "Create a distinctive, modern homepage with clean editorial typography."),
            ApprovalTerm(label: "Won't touch", words: "No backend or CMS changes."),
            ApprovalTerm(label: "Done when", words: "Homepage shows prominent heading. (shown in a screenshot)\npnpm build succeeds. (runs automatically)"),
            ApprovalTerm(label: "Agent", words: "Codex · gpt-6-astra plans, builds, fixes and reviews"),
            ApprovalTerm(label: "Files", words: "only README.md, src/routes/index.tsx, node-compile-cache/v26"),
        ]
        let digest = ApprovalPlanDigest.parse(from: terms)
        #expect(digest.goal?.contains("editorial typography") == true)
        #expect(digest.addedFiles == ["node-compile-cache/v26"])
        #expect(digest.removedFiles.isEmpty)
        #expect(digest.files.count == 3)
        #expect(digest.checks.count == 2)
        #expect(digest.checks[0].badge == "Visual")
        #expect(digest.checks[1].badge == "Auto")
        #expect(digest.wontTouch == "No backend or CMS changes.")
    }

    @Test("ToolrollClient.parseRedirectFeedback extracts ?problem= and ?said= from 303 redirect URLs")
    func redirectFeedbackParsing() {
        let probURL = URL(string: "http://127.0.0.1:4180/settings/models?problem=Enter%20your%20Toolroll%20password%20to%20change%20models.")!
        let probRes = ToolrollClient.parseRedirectFeedback(finalURL: probURL, locationHeader: nil)
        #expect(probRes.problem == "Enter your Toolroll password to change models.")
        #expect(probRes.said == nil)

        let saidURL = URL(string: "http://127.0.0.1:4180/settings/models?said=All%20projects%3A%201%20change%20saved.")!
        let saidRes = ToolrollClient.parseRedirectFeedback(finalURL: saidURL, locationHeader: nil)
        #expect(saidRes.said == "All projects: 1 change saved.")
        #expect(saidRes.problem == nil)
    }

    @Test("Local session WebSocket request carries toolroll.key.<key> protocol and live terminal start works when TOOLROLL_TEST_LOCAL_TERM=1")
    func localWebSocketMutationKeyAndOptionalLiveTerm() async throws {
        let fakeKey = String(repeating: "a", count: 64)
        let creds = LocalSessionCredentials(
            origin: "http://127.0.0.1:4180",
            account: "alex",
            cookieHeader: "toolroll_session=abc",
            csrf: "csrf123",
            key: fakeKey,
            epoch: "e1",
            databasePath: "/tmp/orders.db"
        )
        let client = ToolrollClient(localSession: creds)
        let wsReq = try await client.webSocketRequest(terminalId: String(repeating: "f", count: 32))
        #expect(wsReq.value(forHTTPHeaderField: "Sec-WebSocket-Protocol") == "toolroll, toolroll.key.\(fakeKey)")
        #expect(wsReq.value(forHTTPHeaderField: "x-toolroll-key") == fakeKey)
        #expect(wsReq.value(forHTTPHeaderField: "Origin") == "http://127.0.0.1:4180")

        guard ProcessInfo.processInfo.environment["TOOLROLL_TEST_LOCAL_TERM"] == "1" else { return }
        let liveCreds = await LocalConsoleConnector.discoverAndConnect()
        #expect(liveCreds != nil)
        guard let liveCreds else { return }
        let liveClient = ToolrollClient(localSession: liveCreds)
        let state = try await liveClient.fetchTerminals()
        #expect(state.available == true)
        let projects = state.projects
        #expect(!projects.isEmpty)
        let term = try await liveClient.startOrReuseTerminal(
            taskId: "smoke-test",
            project: projects.first?.name,
            runId: nil,
            program: "shell"
        )
        #expect(!term.id.isEmpty)
        let liveSession = await LiveTerminalSession()
        await liveSession.attach(client: liveClient, terminalId: term.id, taskId: nil, program: term.program, branch: term.branch)
        try await Task.sleep(for: .milliseconds(700))
        await MainActor.run {
            #expect(liveSession.connectionState == .connected)
            #expect(!liveSession.renderLines.isEmpty)
            liveSession.disconnect()
        }
    }

    @Test("DiffLine classifies engine-api addition, deletion, context, and meta kinds accurately")
    func diffLineKindClassification() {
        let added = DiffLine(kind: "addition", text: "let x = 1", oldLine: nil, newLine: 10)
        let deleted = DiffLine(kind: "deletion", text: "let x = 0", oldLine: 10, newLine: nil)
        let context = DiffLine(kind: "context", text: "return x", oldLine: 11, newLine: 11)
        let meta = DiffLine(kind: "meta", text: "\\ No newline at end of file", oldLine: nil, newLine: nil)

        #expect(added.isAddition && !added.isDeletion && !added.isMeta)
        #expect(deleted.isDeletion && !deleted.isAddition && !deleted.isMeta)
        #expect(!context.isAddition && !context.isDeletion && !context.isMeta)
        #expect(meta.isMeta && !meta.isAddition && !meta.isDeletion)
    }

    @Test("ElementStyleMetrics safely clamps Tailwind rounded-full 3.4e38, Infinity, and NaN without Int overflow")
    func elementStyleMetricsOverflowProtection() {
        let metrics = ElementStyleMetrics(
            width: 120,
            height: 36,
            padding: .nan,
            gap: .infinity,
            fontSize: 14,
            fontWeight: 600,
            borderRadius: Double(Float.greatestFiniteMagnitude),
            opacity: .nan
        )
        #expect(metrics.padding == 0)
        #expect(metrics.gap == 9999)
        #expect(metrics.borderRadius == 9999)
        #expect(metrics.opacity == 1)
        #expect(ElementStyleMetrics.safeInt(Double(Float.greatestFiniteMagnitude)) == 9999)
        #expect(ElementStyleMetrics.safeInt(.infinity) == 9999)
        #expect(ElementStyleMetrics.safeInt(.nan) == 0)
    }

    @Test("ModelOption.formValue prefixes provider|model for POST /settings/models/agent")
    func modelOptionFormValueFormatting() async throws {
        let raw = ModelOption(value: "claude-opus-5-5", label: "Claude Opus 5.5")
        #expect(raw.formValue(forProvider: "claude") == "claude|claude-opus-5-5")
        let alreadyPrefixed = ModelOption(value: "codex|gpt-6-astra", label: "GPT-6 Astra")
        #expect(alreadyPrefixed.formValue(forProvider: "codex") == "codex|gpt-6-astra")

        guard ProcessInfo.processInfo.environment["TOOLROLL_TEST_LOCAL_MODELS"] == "1" else { return }
        let creds = await LocalConsoleConnector.discoverAndConnect()
        #expect(creds != nil)
        guard let creds else { return }
        let client = ToolrollClient(localSession: creds)
        let before = try await client.fetchModels()
        guard let planRole = before.roles.first(where: { $0.key == "plan" }),
              let buildRole = before.roles.first(where: { $0.key == "build" }),
              let reviewRole = before.roles.first(where: { $0.key == "review" })
        else { return }
        let origPlan = planRole.current
        let origBuild = buildRole.current
        let origReview = reviewRole.current

        let gemTarget = "gemini|gemini-4-argon"
        let opusTarget = "claude|claude-opus-5-5"
        let astraTarget = "codex|gpt-6.2-astra"
        let reply = try await client.updateModels(
            digest: before.digest,
            fields: ["plan": gemTarget, "build": opusTarget, "review": astraTarget]
        )
        #expect(!reply.isEmpty)
        let mid = try await client.fetchModels()
        #expect(mid.roles.first(where: { $0.key == "plan" })?.current == gemTarget)
        #expect(mid.roles.first(where: { $0.key == "build" })?.current == opusTarget)
        #expect(mid.roles.first(where: { $0.key == "review" })?.current == astraTarget)
        var restore: [String: String] = [:]
        if !origPlan.isEmpty { restore["plan"] = origPlan }
        if !origBuild.isEmpty { restore["build"] = origBuild }
        if !origReview.isEmpty { restore["review"] = origReview }
        if !restore.isEmpty {
            _ = try await client.updateModels(digest: mid.digest, fields: restore)
        }
    }

    @Test("LiveActivityTimeline collapses consecutive redacted commands and pairs step status")
    func testLiveActivityTimelineGrouping() throws {
        let records: [LiveAgentRecord] = [
            LiveAgentRecord(k: "open", detail: "base"),
            LiveAgentRecord(k: "say", textLines: ["I'll inspect the repo."]),
            LiveAgentRecord(k: "step", stepId: "s1", kind: "command"),
            LiveAgentRecord(k: "done", stepId: "s1", ok: true),
            LiveAgentRecord(k: "step", stepId: "s2", kind: "command"),
            LiveAgentRecord(k: "done", stepId: "s2", ok: true),
            LiveAgentRecord(k: "step", stepId: "s3", kind: "command"),
            LiveAgentRecord(k: "done", stepId: "s3", ok: false),
            LiveAgentRecord(k: "say", textLines: ["Found the issue."]),
            LiveAgentRecord(k: "step", stepId: "s4", kind: "edit", target: "STANDING-ORDERS-PLAN.json"),
            LiveAgentRecord(k: "done", stepId: "s4", ok: true),
            LiveAgentRecord(k: "step", stepId: "s5", kind: "command", target: "pnpm build"),
            LiveAgentRecord(k: "done", stepId: "s5", ok: true, out: ["Built in 1.2s"]),
            LiveAgentRecord(k: "end")
        ]

        let timeline = LiveActivityTimeline.build(from: records, isLive: false)
        #expect(timeline.hasHiddenCommands == true)
        #expect(timeline.items.count == 5)

        if case .message(_, let text) = timeline.items[0] {
            #expect(text == "I'll inspect the repo.")
        } else {
            Issue.record("Expected message first")
        }

        if case .hiddenSteps(_, let kind, let count, let failedCount, let runningCount) = timeline.items[1] {
            #expect(kind == "command")
            #expect(count == 3)
            #expect(failedCount == 1)
            #expect(runningCount == 0)
            #expect(
                LiveActivityItem.hiddenStepLabel(kind: kind, count: count, failedCount: failedCount, runningCount: runningCount)
                == "Ran 3 commands · 1 failed"
            )
        } else {
            Issue.record("Expected collapsed hiddenSteps second")
        }

        if case .step(_, let kind, let summary, let status, _) = timeline.items[3] {
            #expect(kind == "edit")
            #expect(summary == "STANDING-ORDERS-PLAN.json")
            #expect(status == .succeeded)
        } else {
            Issue.record("Expected named edit step fourth")
        }

        if case .step(_, let kind, let summary, let status, let out) = timeline.items[4] {
            #expect(kind == "command")
            #expect(summary == "pnpm build")
            #expect(status == .succeeded)
            #expect(out == ["Built in 1.2s"])
        } else {
            Issue.record("Expected visible command step fifth")
        }

        let json = """
        [
          {"k":"say","at":"2026-12-28T10:00:00Z","t":["Checking files."]},
          {"k":"step","at":"2026-12-28T10:00:01Z","id":"s1","kind":"read","target":"src/app.ts"},
          {"k":"done","at":"2026-12-28T10:00:02Z","id":"s1","ok":true,"out":["ok"]},
          {"k":"step","at":"2026-12-28T10:00:03Z","id":"s2","kind":"command"},
          {"k":"done","at":"2026-12-28T10:00:04Z","id":"s2","ok":true}
        ]
        """
        let firstDecode = try JSONDecoder().decode([LiveAgentRecord].self, from: Data(json.utf8))
        let secondDecode = try JSONDecoder().decode([LiveAgentRecord].self, from: Data(json.utf8))
        let firstTimeline = LiveActivityTimeline.build(from: firstDecode, isLive: false)
        let secondTimeline = LiveActivityTimeline.build(from: secondDecode, isLive: false)
        #expect(firstTimeline.items.count == 3)
        #expect(firstTimeline == secondTimeline)
        #expect(firstTimeline.items.map(\.id) == secondTimeline.items.map(\.id))

        let subRecords = [
            LiveAgentRecord(k: "step", at: "2026-12-28T10:00:01Z", stepId: "u1", kind: "read", target: "README.md", subIndex: 2)
        ]
        let subagents = LiveSubagentGroup.build(from: subRecords, isLive: false).helpers
        #expect(subagents.first?.title == "Helper agent 2")
        #expect(subagents.first?.status == .stopped)
        let finished = LiveSubagentGroup.build(from: subRecords + [LiveAgentRecord(k: "end", ok: true, subIndex: 2)], isLive: false)
        #expect(finished.helpers.first?.status == .finished)
    }

    @Test("ComposerAttachmentStore saves pasted images, detects folders, and formats context submissions")
    func testComposerAttachmentStore() throws {
        let tmpDir = FileManager.default.temporaryDirectory
            .appendingPathComponent("toolroll-att-test-\(UUID().uuidString)", isDirectory: true)
        try FileManager.default.createDirectory(at: tmpDir, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: tmpDir) }

        let savedImg = try ComposerAttachmentStore.saveImageData(
            Data([0x89, 0x50, 0x4E, 0x47]),
            pixelSize: "1440×900",
            suggestedName: "Homepage mock",
            in: tmpDir
        )
        #expect(savedImg.kind == .image)
        #expect(FileManager.default.fileExists(atPath: savedImg.path))
        #expect(savedImg.pixelSize == "1440×900")

        let folderAtt = ComposerAttachmentStore.makeAttachment(for: tmpDir)
        #expect(folderAtt?.kind == .folder)
        #expect(folderAtt?.path == tmpDir.standardizedFileURL.path)

        let composed = ComposerAttachmentStore.composeSubmission(
            text: "Match the spacing in this screenshot",
            attachments: [folderAtt!, savedImg]
        )
        #expect(composed.title == "Match the spacing in this screenshot")
        #expect(composed.goal.contains("Attached context:"))
        #expect(composed.goal.contains("- Folder: \(tmpDir.standardizedFileURL.path)"))
        #expect(composed.goal.contains("- Image: \(savedImg.path) (1440×900)"))

        let imageOnly = ComposerAttachmentStore.composeSubmission(text: "", attachments: [savedImg])
        #expect(imageOnly.title.contains("Homepage mock"))
        #expect(imageOnly.combinedMessage.contains(savedImg.path))
    }

    @Test("LocalWorkspaceDiscovery detects Git repos, setup commands, and Claude/Codex/Gemini CLI threads")
    func testLocalWorkspaceDiscovery() throws {
        let root = FileManager.default.temporaryDirectory
            .appendingPathComponent("toolroll-discovery-\(UUID().uuidString)", isDirectory: true)
        try FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: root) }

        let repo = root.appendingPathComponent("sample-web", isDirectory: true)
        try FileManager.default.createDirectory(at: repo.appendingPathComponent(".git", isDirectory: true), withIntermediateDirectories: true)
        try "ref: refs/heads/feat/hero\n".write(to: repo.appendingPathComponent(".git/HEAD"), atomically: true, encoding: .utf8)
        try "lockfileVersion: 9.0\n".write(to: repo.appendingPathComponent("pnpm-lock.yaml"), atomically: true, encoding: .utf8)

        let repos = LocalWorkspaceDiscovery.scanGitRepositories(roots: [root], maxDepth: 2, limit: 10)
        #expect(repos.count == 1)
        #expect(repos[0].name == "sample-web")
        #expect(repos[0].branch == "feat/hero")
        #expect(repos[0].suggestedSetupCommand == "pnpm install --frozen-lockfile")

        let claudeDir = root.appendingPathComponent(".claude/projects/-tmp-sample-web", isDirectory: true)
        try FileManager.default.createDirectory(at: claudeDir, withIntermediateDirectories: true)
        let claudeSession = """
        {"type":"user","sessionId":"cl-123","cwd":"\(repo.path)","gitBranch":"feat/hero","message":{"role":"user","content":"Polish the homepage spacing and typography"}}
        {"type":"assistant","sessionId":"cl-123","message":{"role":"assistant","content":[{"type":"text","text":"Updated the hero grid and type scale."}]}}
        """
        try claudeSession.write(to: claudeDir.appendingPathComponent("cl-123.jsonl"), atomically: true, encoding: .utf8)

        let codexDir = root.appendingPathComponent(".codex/sessions/2026/11/21", isDirectory: true)
        try FileManager.default.createDirectory(at: codexDir, withIntermediateDirectories: true)
        let codexSession = """
        {"type":"session_meta","payload":{"id":"cx-456","cwd":"\(repo.path)","git":{"branch":"feat/hero"}}}
        {"type":"event_msg","payload":{"type":"user_message","message":"Add dark mode contrast checks"}}
        {"type":"event_msg","payload":{"type":"agent_message","message":"Added contrast assertions."}}
        """
        try codexSession.write(to: codexDir.appendingPathComponent("rollout-cx-456.jsonl"), atomically: true, encoding: .utf8)

        let geminiDir = root.appendingPathComponent(".gemini/tmp/sample-web/chats", isDirectory: true)
        try FileManager.default.createDirectory(at: geminiDir, withIntermediateDirectories: true)
        try repo.path.write(to: root.appendingPathComponent(".gemini/tmp/sample-web/.project_root"), atomically: true, encoding: .utf8)
        let geminiSession = """
        {"sessionId":"gm-789","startTime":"2026-11-21T20:00:00Z"}
        {"type":"user","content":[{"text":"<session_context>ignore me</session_context>"}]}
        {"type":"user","content":[{"text":"Plan the release update flow"}]}
        {"type":"gemini","content":[{"text":"Here is a 3-step plan."}]}
        """
        try geminiSession.write(to: geminiDir.appendingPathComponent("session-gm-789.jsonl"), atomically: true, encoding: .utf8)

        let threads = LocalWorkspaceDiscovery.scanCliThreads(home: root, limit: 10)
        #expect(threads.count == 3)
        let providers = Set(threads.map(\.provider))
        #expect(providers == [.claude, .codex, .gemini])

        let geminiThread = try #require(threads.first(where: { $0.provider == .gemini }))
        #expect(geminiThread.title == "Plan the release update flow")
        #expect(geminiThread.resumeCommand == "gemini --resume gm-789")

        let geminiMsgs = LocalWorkspaceDiscovery.loadCliThreadMessages(thread: geminiThread)
        #expect(geminiMsgs.count == 2)
        #expect(geminiMsgs[0].role == "user")
        #expect(geminiMsgs[1].role == "assistant")
    }

    @Test("LocalWorkspaceDiscovery detects all 8 Tier-1 CLI binaries across enriched PATH and surfaces detectedReadyAgents")
    func testLocalWorkspaceDiscoveryTier1Agents() throws {
        let root = FileManager.default.temporaryDirectory
            .appendingPathComponent("toolroll-tier1-\(UUID().uuidString)", isDirectory: true)
        try FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: root) }

        let localBin = root.appendingPathComponent(".local/bin", isDirectory: true)
        let grokBin = root.appendingPathComponent(".grok/bin", isDirectory: true)
        let nvmBin = root.appendingPathComponent(".nvm/versions/node/v22.14.0/bin", isDirectory: true)
        for dir in [localBin, grokBin, nvmBin] {
            try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        }

        func installExecutable(_ name: String, in dir: URL) throws {
            let url = dir.appendingPathComponent(name)
            try "#!/bin/sh\nexit 0\n".write(to: url, atomically: true, encoding: .utf8)
            try FileManager.default.setAttributes([.posixPermissions: 0o755], ofItemAtPath: url.path)
        }

        try installExecutable("claude", in: localBin)
        try installExecutable("codex", in: localBin)
        try installExecutable("gemini", in: nvmBin)
        try installExecutable("grok", in: grokBin)
        try installExecutable("copilot", in: localBin)
        try installExecutable("kiro-cli", in: localBin)
        try installExecutable("amp", in: nvmBin)
        try installExecutable("droid", in: localBin)

        try FileManager.default.createDirectory(at: root.appendingPathComponent(".grok", isDirectory: true), withIntermediateDirectories: true)
        try "{\"token\":\"ok\"}".write(to: root.appendingPathComponent(".grok/auth.json"), atomically: true, encoding: .utf8)
        try FileManager.default.createDirectory(at: root.appendingPathComponent(".gemini", isDirectory: true), withIntermediateDirectories: true)
        try "{\"access\":\"ok\"}".write(to: root.appendingPathComponent(".gemini/oauth_creds.json"), atomically: true, encoding: .utf8)

        let enriched = LocalWorkspaceDiscovery.enrichedSearchPaths(environment: ["PATH": "/usr/bin"], home: root)
        #expect(enriched.contains("/opt/homebrew/bin"))
        #expect(enriched.contains("/usr/local/bin"))
        #expect(enriched.contains(localBin.path))
        #expect(enriched.contains(grokBin.path))
        #expect(enriched.contains(nvmBin.path))

        let summary = LocalWorkspaceDiscovery.detectedReadyAgents(
            environment: ["PATH": "/usr/bin", "ANTHROPIC_API_KEY": "test-key", "AMP_API_KEY": "amp-key"],
            home: root,
            searchPaths: [localBin.path, grokBin.path, nvmBin.path]
        )

        #expect(summary.agents.count == 8)
        #expect(summary.agents.allSatisfy { $0.executablePath != nil })
        #expect(summary.readyAgents.map(\.id) == [.claude, .gemini, .grok, .amp])
        #expect(summary.recommendedDefault == .claude)
        #expect(summary.agents.first(where: { $0.id == .claude })?.recommended == true)
        #expect(summary.agents.first(where: { $0.id == .codex })?.status == .needsSignIn)
        #expect(summary.agents.first(where: { $0.id == .codex })?.signInCommand == "codex login")
        #expect(summary.agents.first(where: { $0.id == .kiro })?.binary == "kiro-cli")
        #expect(summary.readinessSummary == "4 agents ready (Claude Code, Gemini CLI, Grok Build, Amp) — pick a repo to start.")

        let emptyRoot = root.appendingPathComponent("empty-home", isDirectory: true)
        try FileManager.default.createDirectory(at: emptyRoot, withIntermediateDirectories: true)
        let noneSummary = LocalWorkspaceDiscovery.detectedReadyAgents(
            environment: [:],
            home: emptyRoot,
            searchPaths: [emptyRoot.path]
        )
        #expect(noneSummary.readyAgents.isEmpty)
        #expect(noneSummary.recommendedDefault == nil)
        #expect(noneSummary.agents.allSatisfy { $0.status == .notInstalled })
        #expect(noneSummary.readinessSummary.contains("npm install -g @anthropic-ai/claude-code"))
    }

    @Test("Command settings accept older servers and send proof only when showing commands")
    func commandSettings() async throws {
        let server = StubServer { request, index in
            if request.method == "POST" { return .done("Saved.") }
            if index == 0 { return StubReply(status: 200, body: Data("<html>Settings</html>".utf8), headers: ["Content-Type": "text/html"]) }
            if index > 3 { return .json(200, #"{"commands":{"on":false,"nonce":"","canEnable":false,"notice":"17"}}"#) }
            return .json(200, index == 1 ? #"{"commands":{"on":false,"nonce":"first"}}"# :
                         #"{"commands":{"on":true,"nonce":"second","canEnable":true}}"#)
        }
        let client = ToolrollClient(localSession: .stub(port: StubRegistry.register(server), csrf: "form"), session: StubURLProtocol.session())
        let legacy = try await client.commandDefault()
        #expect(legacy == nil)
        let off = try await client.commandDefault()
        try await client.changeCommandDefault(try #require(off), password: "fixture")
        let on = try await client.commandDefault()
        try await client.changeCommandDefault(try #require(on), password: "unused")
        _ = try await client.setProjectLiveCommands(repo: "/site", show: true, inherit: true, nonce: "reset", password: "fixture")
        _ = try await client.setProjectLiveCommands(repo: "/site", show: false, inherit: true, nonce: nil, password: "unused")
        let shared = try await client.commandDefault()
        #expect(shared?.canEnable == false && shared?.on == false)
        let notice = try #require(shared?.notice)
        try await client.dismissCommandNotice(notice)
        let reads = server.requests.filter { $0.method == "GET" }
        #expect(reads.count == 4 && reads.allSatisfy { $0.path == "/settings/general" && $0.query == "commands=1" })
        let writes = server.requests.filter { $0.method == "POST" }
        #expect(writes.allSatisfy { $0.path == "/settings/project/live-view" })
        #expect(writes.map(\.form) == [
            ["csrf": "form", "repo": "", "act": "all-on", "nonce": "first", "password": "fixture"],
            ["csrf": "form", "repo": "", "act": "all-off"],
            ["csrf": "form", "repo": "/site", "act": "inherit-on", "nonce": "reset", "password": "fixture"],
            ["csrf": "form", "repo": "/site", "act": "inherit-off"],
            ["csrf": "form", "repo": "", "act": "dismiss", "nonce": "17"]
        ])
    }

    @Test("ToolrollClient.parseProjectSettingsHTML extracts live-view nonce, network switches, and concurrency")
    func testParseProjectSettingsHTML() {
        let html = """
        <span data-live-view-setting="base"> · Commands hidden</span>
        <form id="live-view-form" action="/settings/project/live-view" method="post">
          <input type="hidden" name="repo" value="/tmp/site">
          <input type="hidden" name="act" value="on">
          <input type="hidden" name="nonce" value="nonce-abc-999">
        </form>
        <form action="/settings/project/network" method="post">
        <input id="network-local" name="local" type="checkbox" value="any" checked>
        <input id="network-open" name="mode" type="checkbox" value="open">
        <textarea id="network-hosts" name="hosts">api.stripe.com\n*.github.com</textarea>
        </form>
        <input id="builds-at-once-n" name="concurrency" type="number" value="3">
        """
        let snap = ToolrollClient.parseProjectSettingsHTML(html, repo: "/tmp/site")
        #expect(snap.projectName == "site")
        #expect(snap.liveCommandsShown == false)
        #expect(snap.liveViewNonce == "nonce-abc-999")
        #expect(snap.canEditNetwork)
        #expect(snap.commandChoice == nil)
        let current = ToolrollClient.parseProjectSettingsHTML("""
        <span data-command-choice="off" data-command-default="on"></span>
        <form id="live-reset-form"><input name="nonce" value="reset"></form>
        \(html)
        """, repo: "/tmp/site")
        #expect(current.commandChoice == .off && current.commandDefaultOn)
        #expect(current.commandResetNonce == "reset")
        #expect(current.liveViewNonce == "nonce-abc-999")
        #expect(snap.networkLocalAny == true)
        #expect(snap.networkOpen == false)
        #expect(snap.networkHosts == "api.stripe.com\n*.github.com")
        #expect(snap.concurrency == 3)

        let unavailable = ToolrollClient.parseProjectSettingsHTML("<main></main>", repo: "/tmp/site")
        #expect(!unavailable.canEditNetwork)
        #expect(unavailable.concurrency == nil)
        let readOnly = html.replacingOccurrences(of: "id=\"network-open\"", with: "id=\"network-open\" disabled")
        #expect(!ToolrollClient.parseProjectSettingsHTML(readOnly, repo: "/tmp/site").canEditNetwork)
    }

    @Test("A shell start says whether it is a scratch shell and why; an older server's reply still decodes")
    func shellStartScratchAndNote() throws {
        let legacy = try JSONDecoder().decode(StartRemoteTerminalResponse.self, from: Data(#"{"ok":true,"id":"t1","branch":"toolroll/live-1","program":"shell","reused":false}"#.utf8))
        #expect(legacy.scratch == nil)
        #expect(legacy.note == nil)
        let scratch = StartRemoteTerminalResponse(ok: true, id: "t2", branch: "toolroll/live-2", program: "shell", reused: false, scratch: true, note: "This build has no saved commit yet.")
        let round = try JSONDecoder().decode(StartRemoteTerminalResponse.self, from: JSONEncoder().encode(scratch))
        #expect(round == scratch)
        #expect(round.scratch == true)
    }

    @Test("The server's two local-owner sentences never become a password box; other password refusals do")
    func signInRefusalsMapExactly() {
        #expect(ToolrollClient.refusal("Set a password to do this.") == .passwordNotSet("Set a password to do this."))
        #expect(ToolrollClient.refusal("Sign in with your password to do this.") == .fullSignInNeeded("Sign in with your password to do this."))
        #expect(ToolrollClient.refusal("Enter your Toolroll password to change what builds may reach.") == .passwordRequired("Enter your Toolroll password to change what builds may reach."))
        #expect(ToolrollClient.refusal("An approver for this project changes what its builds may reach.") == .refused("An approver for this project changes what its builds may reach."))
    }

    @Test("A password reaches the server exactly as typed: + & = % and spaces are encoded")
    func formEncodingKeepsEveryCharacter() {
        #expect(ToolrollClient.formEncoded([("password", "a+b&c=d %e")]) == "password=a%2Bb%26c%3Dd%20%25e")
        #expect(ToolrollClient.formEncoded([("csrf", "ab12"), ("local", "any")]) == "csrf=ab12&local=any")
        #expect(ToolrollClient.formEncoded([("password", "pässword")]) == "password=p%C3%A4ssword")
    }

    @Test("A session from an older console doesn't say whether a password is set")
    func sessionPasswordSetDefaultsToUnknown() {
        let creds = LocalSessionCredentials(origin: "http://127.0.0.1:4180", account: "alex", cookieHeader: "s=1", csrf: "c", key: "k", epoch: "e", databasePath: "/tmp/x.db")
        #expect(creds.passwordSet == nil)
        let told = LocalSessionCredentials(origin: "http://127.0.0.1:4180", account: "alex", cookieHeader: "s=1", csrf: "c", key: "k", epoch: "e", databasePath: "/tmp/x.db", passwordSet: false)
        #expect(told.passwordSet == false)
    }

    @Test("AgentRequestStore decodes Node-filed requests from .toolroll-run and resolves them atomically")
    func agentRequestStoreRoundTripAndResolve() throws {
        let tmpDir = FileManager.default.temporaryDirectory
            .appendingPathComponent("toolroll-agent-req-test-\(UUID().uuidString)", isDirectory: true)
        defer { try? FileManager.default.removeItem(at: tmpDir) }
        try FileManager.default.createDirectory(at: tmpDir, withIntermediateDirectories: true)

        let dbPath = tmpDir.appendingPathComponent("orders.db").path
        let filePath = AgentRequestStore.requestsFilePath(databasePath: dbPath)
        #expect(filePath.hasSuffix("/.toolroll-run/agent-requests.json"))

        let req = AgentRequest(
            id: "req_abc1234567",
            kind: .network,
            repo: "/tmp/site",
            projectName: "site",
            requester: "Claude Code",
            summary: "Allow this Mac's local services (localhost / ::1)",
            why: "Vite prerender needs localhost:3000",
            params: AgentRequestParams(local: "any", mode: "allowlist", hosts: ["api.stripe.com"])
        )
        AgentRequestStore.appendForTesting(databasePath: dbPath, request: req)

        let pending = AgentRequestStore.loadPending(databasePath: dbPath)
        #expect(pending.count == 1)
        #expect(pending[0].id == "req_abc1234567")
        #expect(pending[0].params.local == "any")

        let resolved = AgentRequestStore.resolve(databasePath: dbPath, id: req.id, status: .approved, note: "Touch ID")
        #expect(resolved?.status == .approved)
        #expect(resolved?.resolutionNote == "Touch ID")
        #expect(AgentRequestStore.loadPending(databasePath: dbPath).isEmpty)
        #expect(AgentRequestStore.load(databasePath: dbPath).count == 1)
    }

    @Test("Answering one request leaves the others whole, and a failed save isn't an answer")
    func answeringKeepsOtherRequests() throws {
        let dir = NSTemporaryDirectory() + "requests-\(UUID().uuidString)"
        let dbPath = dir + "/orders.db"
        defer {
            try? FileManager.default.setAttributes([.posixPermissions: 0o700], ofItemAtPath: dir)
            try? FileManager.default.removeItem(atPath: dir)
        }
        for id in ["req_one1234567", "req_two1234567"] {
            AgentRequestStore.appendForTesting(databasePath: dbPath, request: AgentRequest(
                id: id, kind: .network, repo: "/tmp/site", projectName: "site", requester: "Claude Code",
                summary: "Allow a host", why: "", params: AgentRequestParams(mode: "allowlist", hosts: [])))
        }
        let file = AgentRequestStore.requestsFilePath(databasePath: dbPath)
        var root = try #require(JSONSerialization.jsonObject(with: Data(contentsOf: URL(fileURLWithPath: file))) as? [String: Any])
        var rows = try #require(root["requests"] as? [[String: Any]])
        for index in rows.indices {
            var params = try #require(rows[index]["params"] as? [String: Any])
            params["change"] = ["add": ["api.stripe.com"], "remove": []]
            rows[index]["params"] = params
        }
        root["requests"] = rows
        try JSONSerialization.data(withJSONObject: root).write(to: URL(fileURLWithPath: file))

        #expect(AgentRequestStore.resolve(databasePath: dbPath, id: "req_one1234567", status: .declined)?.status == .declined)
        let after = try #require(JSONSerialization.jsonObject(with: Data(contentsOf: URL(fileURLWithPath: file))) as? [String: Any])
        let waiting = try #require((after["requests"] as? [[String: Any]])?.first { $0["id"] as? String == "req_two1234567" })
        #expect(((waiting["params"] as? [String: Any])?["change"] as? [String: Any])?["add"] as? [String] == ["api.stripe.com"])

        try FileManager.default.setAttributes([.posixPermissions: 0o500], ofItemAtPath: (file as NSString).deletingLastPathComponent)
        #expect(AgentRequestStore.resolve(databasePath: dbPath, id: "req_two1234567", status: .declined) == nil)
        #expect(AgentRequestStore.loadPending(databasePath: dbPath).map(\.id) == ["req_two1234567"])
    }

    @Test("Direct Chat server DTOs decode cleanly into AgentChatThread view models")
    func directChatDtoDecodingAndProjection() throws {
        let json = """
        {
          "version": 1,
          "room": "direct-chat:a1b2c3d4e5f64789abcd0123456789ab",
          "thread": {
            "id": "a1b2c3d4e5f64789abcd0123456789ab",
            "title": "Tighten header padding",
            "project": "toolroll",
            "branch": "toolroll/chat-a1b2c3d4",
            "provider": "claude",
            "modelId": "opus",
            "posture": {
              "summary": "Runs commands without asking",
              "detail": "Uses Claude auto mode inside this chat's isolated clone.",
              "sandboxed": false
            },
            "running": false,
            "lastStatus": "completed",
            "changedFilesCount": 1,
            "mainDirtyFiles": ["README.md"],
            "createdAt": "2026-11-24T20:00:00.000Z",
            "updatedAt": "2026-11-24T20:01:00.000Z"
          },
          "turns": [
            {
              "id": "11111111111111111111111111111111",
              "seq": 1,
              "userPrompt": "Tighten header padding",
              "switchedFromProvider": "codex",
              "status": "completed",
              "assistantText": "Updated AgentChatView.",
              "errorText": null,
              "createdAt": "2026-11-24T20:00:00.000Z",
              "finishedAt": "2026-11-24T20:01:00.000Z",
              "tools": [
                { "id": "t1", "ordinal": 1, "name": "Edit", "detail": "AgentChatView.swift", "status": "done", "updatedAt": "2026-11-24T20:00:30.000Z" }
              ],
              "artifacts": [
                {
                  "id": "22222222222222222222222222222222",
                  "kind": "output",
                  "filename": "after.png",
                  "mimeType": "image/png",
                  "byteSize": 68,
                  "url": "/engine/direct-chats/a1b2c3d4e5f64789abcd0123456789ab/artifacts/22222222222222222222222222222222",
                  "sourcePath": "after.png",
                  "createdAt": "2026-11-24T20:00:45.000Z"
                }
              ]
            }
          ],
          "attachments": [],
          "ships": [
            {
              "id": "33333333333333333333333333333333",
              "seq": 1,
              "mode": "ship",
              "branch": "tr/dc-3333",
              "candidateSha": "deadbeef12345678",
              "state": "armed",
              "taskId": "dc-33333333333333333333333333333333",
              "prUrl": null,
              "detail": null,
              "createdAt": "2026-11-24T20:02:00.000Z",
              "stateAt": "2026-11-24T20:02:00.000Z"
            }
          ],
          "diff": {
            "changedFiles": ["AgentChatView.swift"],
            "diffText": "+new line",
            "dirty": true
          }
        }
        """
        let detail = try JSONDecoder().decode(DirectChatDetailResponse.self, from: Data(json.utf8))
        let thread = AgentChatThread(detail: detail)
        #expect(thread.id == "a1b2c3d4e5f64789abcd0123456789ab")
        #expect(thread.branch == "toolroll/chat-a1b2c3d4")
        #expect(thread.posture.summary == "Runs commands without asking")
        #expect(thread.mainDirtyFiles == ["README.md"])
        #expect(thread.messages.count == 2)
        #expect(thread.messages[0].switchedFromProvider == .codex)
        #expect(thread.messages[1].tools.count == 1)
        #expect(thread.messages[1].artifacts.count == 1)
        #expect(thread.messages[1].artifacts[0].isImage == true)
        #expect(thread.ships.count == 1)
        #expect(thread.ships[0].canCancel == true)
        #expect(thread.room == "direct-chat:a1b2c3d4e5f64789abcd0123456789ab")

        let failed = DirectChatTurnDTO(id: String(repeating: "b", count: 32), seq: 2, userPrompt: "Check totals",
                                       status: "failed", assistantText: "", failedPatch: "+Round once", createdAt: "now")
        let reply = try #require(AgentChatThread.messagesFromTurns([failed]).last)
        #expect(reply.isError && !reply.text.isEmpty)
        #expect(reply.failedPatch == failed.failedPatch)

        let began = try #require(DirectChatDateParser.parse("2026-11-24T20:00:00Z"))
        let ended = try #require(DirectChatDateParser.parse("2026-11-24T20:00:00.125Z"))
        #expect(ended.timeIntervalSince(began) == 0.125)
        #expect(DirectChatDateParser.parse("unavailable") == nil)
        func snapshot(_ text: String, preserving prior: AgentChatThread?) -> AgentChatThread {
            let active = DirectChatTurnDTO(id: "stream", seq: 3, userPrompt: "Retry", status: "running",
                                           assistantText: text, createdAt: "2026-11-24T20:00:00Z")
            let next = DirectChatDetailResponse(room: detail.room, thread: detail.thread,
                                                turns: detail.turns + [failed, active])
            return AgentChatThread(detail: next, preserving: prior)
        }
        let streaming = snapshot("Checking", preserving: thread)
        let listed = AgentChatThread(summary: detail.thread, preserving: streaming)
        let next = snapshot("Checking totals", preserving: listed)
        #expect(next.messages.prefix(4) == streaming.messages.prefix(4))
        #expect(next.messages.last?.text == "Checking totals")
        #expect(next.messages.last?.timestamp == began)
        #expect(AgentChatThread(detail: detail, preserving: next).messages == thread.messages)
    }

    @Test("A cancel names the newest run, not the live one: a queued task with a finished run has no live run")
    func cancelNamesLatestRun() throws {
        let json = """
        {"version":1,"task":{"id":"t1","root":"t1","title":"Fix","state":"queued","project":null},
         "headline":null,"liveRun":null,"latestRun":3,"models":[{"phase":"build","provider":"codex","model":"gpt-6-sol","chosen":"override"}],"cards":[{"key":"build","label":"Build","state":"stuck","mark":"stuck","sentence":"x","runs":[3]}]}
        """
        let steps = try JSONDecoder().decode(StepCardsResponse.self, from: Data(json.utf8))
        #expect(steps.liveRun == nil)
        #expect(steps.latestRun == 3)
        #expect(steps.shownRunForCancel == 3)
        #expect(steps.modelLabel(forPhase: "build") == "codex · gpt-6-sol")
        #expect(steps.modelLabel(forPhase: "plan") == nil)
        let old = try JSONDecoder().decode(StepCardsResponse.self, from: Data(json.replacingOccurrences(of: "\"latestRun\":3,", with: "").utf8))
        #expect(old.latestRun == nil)
        #expect(old.shownRunForCancel == 3)
    }

    @Test("Work rows land in the right sidebar section: a Cancelled row is muted like Queued but has ended")
    func workRowStatusFromToneAndToken() {
        #expect(TaskStatusTone(workTone: "muted", token: "cancelled") == .finished)
        #expect(TaskStatusTone(workTone: "muted", token: "ready") == .queued)
        #expect(TaskStatusTone(workTone: "attention", token: "assignment-needs-decision") == .needs)
        #expect(TaskStatusTone(workTone: "live", token: "assignment-working") == .running)
        #expect(TaskStatusTone(workTone: "neutral", token: "assignment-working") == .queued)
        #expect(TaskStatusTone(workTone: "problem", token: "failed") == .failed)
        #expect(TaskStatusTone(workTone: "done", token: "assignment-complete") == .finished)
    }

    @Test("A task's own model choices, its shown digest and a change waiting for the run to end decode from the steps read")
    func taskModelChoicesDecode() throws {
        let json = """
        {"version":1,"task":{"id":"t1.2","root":"t1","title":"Fix","state":"queued","project":null},"headline":null,
         "liveRun":5,"latestRun":5,"scopeDigest":"abc","cards":[],
         "agentChoices":{"plan":[{"provider":"claude","model":"sonnet"},{"provider":"codex","model":"gpt-6-sol"}],
                         "build":[{"provider":"codex","model":"gpt-6-sol"}]},
         "pendingAgentChange":{"phase":"build","provider":"codex","model":"gpt-6-sol","when":"next-run","by":"alex","at":"2026-11-22T10:00:00Z","problem":null}}
        """
        let steps = try JSONDecoder().decode(StepCardsResponse.self, from: Data(json.utf8))
        #expect(steps.task.root == "t1")
        #expect(steps.scopeDigest == "abc")
        #expect(steps.agentChoices?.forRole("plan").count == 2)
        #expect(steps.agentChoices?.forRole("all").map(\.formValue) == ["codex|gpt-6-sol"])
        #expect(steps.pendingAgentChange?.when == "next-run")
        #expect(steps.pendingAgentChange?.problem == nil)
    }

    @Test("The server's real Work rows fixture decodes with its groups, non-task asks and paging cursor kept")
    func workRowsKeepsGroupsNeedsNext() throws {
        let url = URL(fileURLWithPath: #filePath)
            .deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
            .appendingPathComponent("test/fixtures/engine-api/work-rows-every-kind.json")
        let data = try Data(contentsOf: url)
        let decoded = try JSONDecoder().decode(WorkRowsResponse.self, from: data)
        let raw = try JSONSerialization.jsonObject(with: data) as! [String: Any]
        #expect(decoded.rows.count == (raw["rows"] as! [Any]).count)
        #expect(decoded.needs.count == (raw["needs"] as! [Any]).count)
        #expect((decoded.groups?.count ?? 0) == ((raw["groups"] as? [Any])?.count ?? 0))
        #expect(decoded.rows.allSatisfy { (0...4).contains($0.rank) })
    }

    @Test("The Work layout falls back to the standard one when missing, unreadable or newer, and never drops a built-in")
    func workLayoutFallsBack() throws {
        let defaults = UserDefaults(suiteName: "work-layout-\(UUID().uuidString)")!
        #expect(WorkLayout.load(from: defaults) == .standard)
        defaults.set(Data("not json".utf8), forKey: WorkLayout.defaultsKey)
        #expect(WorkLayout.load(from: defaults) == .standard)
        WorkLayout(schema: "toolroll.work-layout/v9", widgets: []).save(to: defaults)
        #expect(WorkLayout.load(from: defaults) == .standard)
        WorkLayout(widgets: [WorkWidgetInstance(id: "list", kind: .list, isHidden: false),
                             WorkWidgetInstance(id: "list2", kind: .list, isHidden: true)]).save(to: defaults)
        let loaded = WorkLayout.load(from: defaults)
        #expect(loaded.widgets.map(\.kind) == [.list, .header, .limits, .automations])
        let edited = loaded.moving("header", by: -1).togglingHidden("limits")
        edited.save(to: defaults)
        #expect(WorkLayout.load(from: defaults).widgets.map(\.kind) == [.header, .list, .limits, .automations])
        #expect(WorkLayout.load(from: defaults).widgets.first { $0.kind == .limits }?.isHidden == true)
    }

    @Test("Limits read honestly: plain window names, plan casing, and a passed reset means probably clear, not reached")
    func providerLimitWords() {
        let now = ISO8601DateFormatter().date(from: "2026-11-23T05:00:00Z")!
        let claude = ProviderLimit(provider: "claude", plan: nil, window: "seven_day", usedPercent: 100, reached: true,
                                   resetsAt: "2026-11-21T07:00:00.000Z", observedAt: "2026-11-19T07:17:40.670Z")
        let codex = ProviderLimit(provider: "codex", plan: "pro", window: "seven_day", usedPercent: 24, reached: false,
                                  resetsAt: "2026-11-25T17:19:22.000Z", observedAt: "2026-11-23T04:07:34.515Z")
        #expect(claude.windowLabel == "Weekly")
        #expect(codex.planLabel == "Pro")
        #expect(claude.planLabel == nil)
        #expect(claude.isReachedNow(now: now) == false)
        if case .passed = claude.resetState(now: now) {} else { Issue.record("Claude's reset is in the past") }
        if case .upcoming = codex.resetState(now: now) {} else { Issue.record("Codex's reset is ahead") }
        #expect(ProviderLimit(provider: "x", window: "five_hour", usedPercent: 1, reached: false).resetState(now: now) == .unknown)
    }

    @Test("Automations decode, and Run now presses a button trigger, else checks a scheduled one, never a paused one")
    func automationsRunNow() throws {
        let json = """
        {"version":1,"canAct":true,"automations":[
          {"id":1,"name":"Morning triage","project":"my-site","group":"on","starts":"Every weekday at 09:00","nextAt":"2026-11-24T09:00:00.000Z",
           "waiting":0,"inProgress":0,"trouble":null,
           "triggers":[{"id":7,"kind":"schedule","words":"Every weekday at 09:00","state":"active","nextAt":"2026-11-24T09:00:00.000Z",
                        "lastAt":null,"lastOutcome":null,"failures":0,"canPress":false,"canCheck":true}]},
          {"id":2,"name":"Ship notes","project":null,"group":"paused","starts":"When someone presses Ship","nextAt":null,
           "waiting":0,"inProgress":0,"trouble":null,
           "triggers":[{"id":8,"kind":"button","words":"Ship","state":"paused","nextAt":null,"lastAt":null,"lastOutcome":null,
                        "failures":0,"canPress":true,"canCheck":false}]}]}
        """
        let read = try JSONDecoder().decode(AutomationsResponse.self, from: Data(json.utf8))
        #expect(read.automations.count == 2)
        #expect(read.automations[0].runNowTrigger?.id == 7)
        #expect(read.automations[0].isPaused == false)
        #expect(read.automations[1].isPaused == true)
        #expect(read.automations[1].runNowTrigger == nil)
    }

    @Test("Projects decode: the console's projects and the repositories it found")
    func projectsDecode() throws {
        let json = """
        {"version":1,"canAdd":true,
         "projects":[{"name":"toolroll","path":"/Users/me/Documents/toolroll"}],
         "found":[{"name":"crate","path":"/Users/me/Documents/crate"}]}
        """
        let read = try JSONDecoder().decode(ProjectsResponse.self, from: Data(json.utf8))
        #expect(read.canAdd)
        #expect(read.projects.map(\.name) == ["toolroll"])
        #expect(read.found.first?.id == "/Users/me/Documents/crate")
    }

    @Test("Ask Lead from Canvas carries the screen, source and question; a bare question stays bare")
    func leadAskContext() {
        let withPlace = LeadAskContext.message(question: " how do we change this? ", project: "site", route: "/",
                                               file: "src/routes/index.tsx", line: 61, element: nil)
        #expect(withPlace.hasPrefix("how do we change this?"))
        #expect(withPlace.contains("Screen: site /"))
        #expect(withPlace.contains("Source: src/routes/index.tsx:61"))
        let bare = LeadAskContext.message(question: "why?", project: nil, route: "", file: nil, line: nil, element: nil)
        #expect(bare == "why?")
    }

    @Test("A Lead send's request id is the 32 hex characters the server takes, and the chat read keeps its session")
    func leadSendShape() throws {
        let id = ToolrollClient.leadRequestId()
        #expect(id.count == 32)
        #expect(id.allSatisfy { "0123456789abcdef".contains($0) })
        let payload = """
        {"version":1,"room":"chat","session":7,"leadName":"Lead","canSend":true,"busy":false,"pendingProposals":1,"queued":[],
         "messages":[{"id":12,"role":"assistant","text":"Ready to file the homepage fix.","activity":"Checked 2 files","createdAt":"2026-11-24T18:00:00Z",
           "cards":[{"id":99,"kind":"task","label":"New task","state":"pending","data":false,"lines":["Fix homepage corner","Replace orange dots with cobalt"],
             "said":null,"note":null,"primary":{"kind":"confirm","label":"File task","irreversible":false,"native":false},"dismissable":true,
             "links":[{"label":"Open task","href":"/t/t-1","task":"t-1","tab":"diff"}]}],
           "ask":{"turn":4,"question":"Keep the peel shadow?","options":["Keep subtle shadow","Remove shadow"],"open":true,"stale":false}}]}
        """
        let read = try JSONDecoder().decode(LeadChatResponse.self, from: Data(payload.utf8))
        #expect(read.session == 7)
        #expect(read.pendingProposals == 1)
        #expect(read.messages.count == 1)
        #expect(read.messages[0].cards.count == 1)
        #expect(read.messages[0].cards[0].primary?.label == "File task")
        #expect(read.messages[0].cards[0].links.first?.task == "t-1")
        #expect(read.messages[0].ask?.options == ["Keep subtle shadow", "Remove shadow"])
    }

    @Test("A Lead read lists earlier conversations, an earlier one reads as past, and an older Mac's read has neither")
    func leadEarlierConversations() throws {
        let current = """
        {"version":1,"room":"chat","session":7,"leadName":"Lead","canSend":true,"busy":false,"pendingProposals":0,"queued":[],"messages":[],
         "earlier":[{"id":41,"title":"Fix the homepage corner","place":null,"at":"2026-12-13T18:00:00.000Z"},
                    {"id":40,"title":"Release notes","place":"payments-api","at":"2026-12-12T09:00:00.000Z"}]}
        """
        let read = try JSONDecoder().decode(LeadChatResponse.self, from: Data(current.utf8))
        #expect(read.earlier.map(\.id) == [41, 40])
        #expect(read.earlier[1].place == "payments-api")
        #expect(read.past == nil)
        let past = """
        {"version":1,"room":"chat","session":7,"leadName":"Lead","canSend":false,"busy":false,"pendingProposals":0,"queued":[],"messages":[],
         "earlier":[],"past":{"id":41,"title":"Earlier conversation","endedAt":"2026-12-13T18:05:00.000Z"}}
        """
        let earlier = try JSONDecoder().decode(LeadChatResponse.self, from: Data(past.utf8))
        #expect(earlier.past?.id == 41)
        #expect(earlier.canSend == false)
        let setup = Data(#"{"version":1,"room":"chat","messages":[],"canSend":false,"recovery":"projects"}"#.utf8)
        #expect(try JSONDecoder().decode(LeadChatResponse.self, from: setup).recovery == "projects")
        let older = try JSONDecoder().decode(LeadChatResponse.self, from: Data(#"{"version":1,"room":"chat","messages":[]}"#.utf8))
        #expect(older.earlier.isEmpty && older.past == nil)
        #expect(ToolrollClient.leadChatPath(project: "/r/a b", past: nil) == "/engine/chat?project=/r/a%20b")
        #expect(ToolrollClient.leadChatPath(project: "/r/a", past: 41) == "/engine/chat?past=41")
    }

    @Test("Direct Chat demo fixtures include isolated branch, diff, and valid PNG artifact")
    func directChatDemoFixturesReady() throws {
        #expect(DemoFixtures.directChatThreads.count == 1)
        let thread = try #require(DemoFixtures.directChatThreads.first)
        #expect(thread.branch.hasPrefix("toolroll/chat-"))
        #expect(DemoFixtures.directChatDiffs[thread.id]?.changedFiles.count == 2)
        #expect(DemoFixtures.demoArtifactPngData.starts(with: [0x89, 0x50, 0x4E, 0x47]))
    }

    @Test("TaskResultResponse decodes verified Scout report payload with findings and follow-ups")
    func taskResultReportDecodesCleanly() throws {
        let payload = """
        {
          "version": 1,
          "task": "review-the-homepage",
          "deliverable": "report",
          "run": 27,
          "role": "scout",
          "outcome": "built",
          "verdict": null,
          "summary": "Clarify Alex's role and feature real work.",
          "report": {
            "ok": true,
            "title": "Homepage review",
            "summary": "Clarify Alex's role and feature real work.",
            "document": "## Findings\\n\\n- Show real work.",
            "truncated": false,
            "items": [
              { "title": "Rotating hero", "why": "Hard to tell role", "url": "https://example.com/", "image": null }
            ],
            "followUps": [
              { "title": "Update hero copy", "goal": "State role clearly" }
            ],
            "shots": []
          },
          "handoff": null,
          "screenshots": []
        }
        """
        let decoded = try JSONDecoder().decode(TaskResultResponse.self, from: Data(payload.utf8))
        #expect(decoded.deliverable == "report")
        #expect(decoded.run == 27)
        let report = try #require(decoded.report)
        #expect(report.ok == true)
        #expect(report.title == "Homepage review")
        #expect(report.items.count == 1)
        #expect(report.followUps.count == 1)
        #expect(report.followUps[0].title == "Update hero copy")
    }

    @Test("WorkspaceThemeStore parses chat-bubble and chat-bubble-ink overrides without forcing dark base")
    func workspaceThemeParsesChatBubbleRoles() throws {
        let toml = """
        theme = "terminal"

        [colors]
        chat-bubble = "#ffbe98"
        chat-bubble-ink = "#171717"
        """
        let cfg = WorkspaceThemeStore.parse(toml: toml)
        let palette = try #require(cfg.effectiveCustomPalette)
        #expect(palette.chatBubble == "#ffbe98")
        #expect(palette.chatBubbleInk == "#171717")
        #expect(palette.base == "system")
    }

    @Test("ComposerAttachmentStore parses Attached context images, files, and folders out of message text")
    func parseAttachedContextExtractsImages() throws {
        let raw = """
        why does it look yellow

        Attached context:
        - Image: /Users/me/Library/Application Support/CleanShot/CleanShot 2026-11-24@2x.png (1814×304)
        - File: /Users/me/repo/README.md
        - Folder: /Users/me/repo/src
        """
        let parsed = ComposerAttachmentStore.parseAttachedContext(from: raw)
        #expect(parsed.body == "why does it look yellow")
        #expect(parsed.attachments.count == 3)
        #expect(parsed.attachments[0].kind == .image)
        #expect(parsed.attachments[0].path == "/Users/me/Library/Application Support/CleanShot/CleanShot 2026-11-24@2x.png")
        #expect(parsed.attachments[0].pixelSize == "1814×304")
        #expect(parsed.attachments[1].kind == .file)
        #expect(parsed.attachments[1].displayName == "README.md")
        #expect(parsed.attachments[2].kind == .folder)
        #expect(parsed.attachments[2].displayName == "src")
    }

    @Test("Step-up ApprovalCard preserves terms, digest, nonce, and inline prompt without browser detour wording")
    func stepUpApprovalCardDecodesAndFullSignInStaysNative() throws {
        let json = """
        {
          "version": 1,
          "task": "t-protected",
          "key": "0123456789abcdef0123456789abcdef",
          "digest": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
          "nonce": "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
          "terms": [
            { "label": "Goal", "words": "Rotate secrets cleanly." }
          ],
          "problem": "Enter your password to approve."
        }
        """
        let card = try JSONDecoder().decode(ApprovalCard.self, from: Data(json.utf8))
        #expect(card.digest == "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa")
        #expect(card.nonce == "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb")
        #expect(card.terms.count == 1)
        #expect(card.problem == "Enter your password to approve.")
        #expect(ToolrollClientError.fullSignInNeeded("Sign in with your password to do this.").errorDescription?.contains("browser") == false)
        #expect(DemoFixtures.steps(for: "t-auth-refresh").headline?.contains("browser") == false)
    }

    @Test("PhonePairingParser decodes Telegram, Slack, Discord, and Teams settings states and minted pairing codes")
    func phonePairingParserDecodesAllStates() {
        let tgEmpty = """
        <section id="telegram-bot"><h2>1. Bot token <span> · Not saved</span></h2><p>No Telegram bot is connected yet.</p></section>
        """
        let s1 = PhonePairingParser.parse(html: tgEmpty, channel: .telegram)
        #expect(s1.botConnected == false)
        #expect(s1.isPaired == false)
        #expect(s1.pairingCode == nil)

        let tgCode = """
        <section id="telegram-bot"><h2>1. Bot token <span> · Saved</span></h2></section>
        <section id="telegram-pair"><h2>2. Pair your phone <span> · Code ready</span></h2><code class="k-mono">/pair ABCD-1234</code></section>
        """
        let s2 = PhonePairingParser.parse(html: tgCode, channel: .telegram)
        #expect(s2.botConnected == true)
        #expect(s2.isPaired == false)
        #expect(s2.pairingCode == "/pair ABCD-1234")

        let tgPaired = """
        <section id="telegram-bot"><h2>1. Bot token <span> · Saved</span></h2></section>
        <section id="telegram-pair"><p>Your phone is paired. No teammates are paired yet.</p><form id="telegram-unpair-form"></form></section>
        """
        let s3 = PhonePairingParser.parse(html: tgPaired, channel: .telegram)
        #expect(s3.botConnected == true)
        #expect(s3.isPaired == true)
        #expect(s3.isLive == true)

        let slackCode = """
        <section id="connection"><h2>Acme Workspace <span class="k-chip">Connected</span></h2></section>
        <section id="pair"><code class="k-mono">pair WXYZ-9876</code></section>
        """
        let s4 = PhonePairingParser.parse(html: slackCode, channel: .slack)
        #expect(s4.botConnected == true)
        #expect(s4.isLive == true)
        #expect(s4.isPaired == false)
        #expect(s4.workspaceLabel == "Acme Workspace")
        #expect(s4.pairingCode == "pair WXYZ-9876")

        let discordError = """
        <p class="k-notice" role="alert">Enter your Toolroll password to change your phone pairing.</p>
        <section id="connect"><form id="connect-form"></form></section>
        """
        let s5 = PhonePairingParser.parse(html: discordError, channel: .discord)
        #expect(s5.botConnected == false)
        #expect(s5.problem == "Enter your Toolroll password to change your phone pairing.")
    }

    @Test("LocalDaemonBootstrapper enriches Finder PATH, prefers bundled daemon > CLI > npx, and surfaces install command")
    func localDaemonBootstrapperResolutionAndArgs() {
        let launcher = "/Applications/Toolroll.app/Contents/Resources/bin/toolroll"
        let external = "/opt/homebrew/bin/toolroll"
        for available in [[launcher], [launcher, external], [external], []] {
            let found = BackgroundServiceBridge.locateToolrollBinary(
                bundleResourcePath: "/Applications/Toolroll.app/Contents/Resources",
                isExecutable: { available.contains($0) }
            )
            #expect(found == available.first)
        }

        let enriched = LocalDaemonBootstrapper.enrichedPATH(base: "/usr/bin:/bin", home: "/Users/alex")
        let dirs = enriched.split(separator: ":").map(String.init)
        #expect(Array(dirs.prefix(4)) == ["/Users/alex/.local/bin", "/Users/alex/.bun/bin", "/Users/alex/.gemini/bin", "/opt/homebrew/bin"])
        #expect(dirs.contains("/Users/alex/.grok/bin"))
        #expect(dirs.contains("/Users/alex/.npm-global/bin"))
        #expect(dirs.contains("/Users/alex/Library/pnpm"))
        #expect(dirs.contains("/usr/bin"))

        let bundled = LocalDaemonBootstrapper.resolvePlan(
            home: "/Users/alex",
            bundleResourcePath: "/Applications/Toolroll.app/Contents/Resources",
            env: ["PATH": "/usr/bin"],
            isExecutable: { path in
                path == "/Applications/Toolroll.app/Contents/Resources/daemon/node"
                    || path == "/opt/homebrew/bin/toolroll"
            },
            fileExists: { path in
                path == "/Applications/Toolroll.app/Contents/Resources/daemon/dist/bin.js"
            }
        )
        #expect(bundled == .bundledScript(
            nodePath: "/Applications/Toolroll.app/Contents/Resources/daemon/node",
            cliPath: "/Applications/Toolroll.app/Contents/Resources/daemon/dist/bin.js"
        ))
        #expect(bundled.supportsSilentAutoStart == true)

        let cli = LocalDaemonBootstrapper.resolvePlan(
            home: "/Users/alex",
            bundleResourcePath: nil,
            env: ["PATH": "/usr/bin"],
            isExecutable: { $0 == "/Users/alex/.npm-global/bin/toolroll" },
            fileExists: { _ in false },
            trust: { $0 == "/Users/alex/.npm-global/bin/toolroll" ? "/Users/alex/.npm-global/lib/node_modules/toolroll/dist/bin.js" : nil }
        )
        #expect(cli == .cliBinary(path: "/Users/alex/.npm-global/lib/node_modules/toolroll/dist/bin.js"))
        #expect(cli.supportsSilentAutoStart == true)

        let checkout = LocalDaemonBootstrapper.resolvePlan(
            home: "/Users/alex",
            bundleResourcePath: nil,
            env: ["PATH": "/usr/bin"],
            isExecutable: { $0 == "/Users/alex/.npm-global/bin/toolroll" },
            fileExists: { _ in false },
            trust: { _ in nil }
        )
        #expect(checkout == .missingRuntime(installCommand: LocalDaemonBootstrapper.recommendedInstallCommand))

        let npx = LocalDaemonBootstrapper.resolvePlan(
            home: "/Users/alex",
            bundleResourcePath: nil,
            env: ["PATH": "/usr/bin"],
            isExecutable: { $0 == "/opt/homebrew/bin/npx" || $0 == "/opt/homebrew/bin/node" },
            fileExists: { _ in false }
        )
        #expect(npx == .npxFallback(npxPath: "/opt/homebrew/bin/npx"))
        #expect(npx.supportsSilentAutoStart == false)

        let missing = LocalDaemonBootstrapper.resolvePlan(
            home: "/Users/alex",
            bundleResourcePath: nil,
            env: ["PATH": "/usr/bin"],
            isExecutable: { _ in false },
            fileExists: { _ in false }
        )
        #expect(missing == .missingRuntime(installCommand: LocalDaemonBootstrapper.recommendedInstallCommand))
        #expect(missing.supportsSilentAutoStart == false)

        let dbPath = LocalDaemonBootstrapper.defaultDatabasePath(
            home: "/Users/alex",
            env: [:],
            fileExists: { $0 == "/Users/alex/.config/toolroll/orders.db" }
        )
        #expect(dbPath == "/Users/alex/.config/toolroll/orders.db")

        let cliSpec = LocalDaemonBootstrapper.launchSpec(
            for: .cliBinary(path: "/opt/homebrew/bin/toolroll"),
            databasePath: "/Users/alex/.config/nightorders/orders.db",
            existingDatabase: true
        )
        #expect(cliSpec?.executable == "/opt/homebrew/bin/toolroll")
        #expect(cliSpec?.arguments == ["up", "--laptop", "--no-open", "--db", "/Users/alex/.config/nightorders/orders.db"])

        let npxSpec = LocalDaemonBootstrapper.launchSpec(
            for: .npxFallback(npxPath: "/opt/homebrew/bin/npx"),
            databasePath: "/Users/alex/.config/nightorders/orders.db",
            existingDatabase: false
        )
        #expect(npxSpec?.executable == "/opt/homebrew/bin/npx")
        #expect(npxSpec?.arguments == ["--yes", "toolroll", "up", "--laptop", "--no-open"])

        for draining in [false, true] {
            for managed in [false, true] {
                for work: Int? in [nil, 0, 1] {
                    let action = LocalDaemonBootstrapper.bundledAction(
                        running: "0.9.271", bundled: "0.9.272", managed: managed, draining: draining, active: work
                    )
                    let idle: BundledDaemonAction = work == nil ? .checkIdle : work == 0 ? .restart : .connect
                    #expect(action == (draining ? .wait : managed ? idle : .connect))
                }
            }
        }
        for version in ["", "unknown", "0.9.272", "0.10.0"] {
            #expect(LocalDaemonBootstrapper.bundledAction(
                running: version, bundled: "0.9.272", managed: true, draining: false, active: 0
            ) == .connect)
        }

        #expect(LocalDaemonBootstrapper.shouldRefreshBundledDaemon(
            runningVersion: "0.9.271", bundledVersion: "0.9.272", activeWorkCount: 0, isManagedBundledService: true
        ) == true)
        #expect(LocalDaemonBootstrapper.shouldRefreshBundledDaemon(
            runningVersion: "0.9.271", bundledVersion: "0.9.272", activeWorkCount: 1, isManagedBundledService: true
        ) == false)
        #expect(LocalDaemonBootstrapper.shouldRefreshBundledDaemon(
            runningVersion: "0.9.271", bundledVersion: "0.9.272", activeWorkCount: 0, isManagedBundledService: false
        ) == false)
        #expect(LocalDaemonBootstrapper.shouldRefreshBundledDaemon(
            runningVersion: "0.9.272", bundledVersion: "0.9.272", activeWorkCount: 0, isManagedBundledService: true
        ) == false)
    }

    @Test("A bundled restart rechecks work, controller identity and the drain under the database lock")
    func bundledRestartAdmission() throws {
        let temporary = try #require(realpath(FileManager.default.temporaryDirectory.path, nil))
        defer { free(temporary) }
        let root = URL(fileURLWithPath: String(cString: temporary)).appendingPathComponent(UUID().uuidString)
        try FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: root) }
        let path = root.appendingPathComponent("orders.db").path
        let target = LocalConsoleDescriptor(origin: "http://127.0.0.1:9876", databasePath: path, account: "alice")
        let epoch = String(repeating: "a", count: 32)
        let console = LoginConsole(target: target, secret: "", pid: 42, port: 9876, socket: "", build: "1.0.0", epoch: epoch)
        var db: OpaquePointer?
        try #require(sqlite3_open(path, &db) == SQLITE_OK)
        defer { sqlite3_close(db) }
        func write(_ sql: String) throws {
            try #require(sqlite3_exec(db, sql, nil, nil, nil) == SQLITE_OK)
        }
        try write("""
            CREATE TABLE console_instance(id, pid, key_epoch);
            INSERT INTO console_instance VALUES(1,42,'\(epoch)');
            CREATE TABLE service_lifecycle(component, pid, state, drain_until);
            INSERT INTO service_lifecycle VALUES('console:9876',42,'started',NULL);
            CREATE TABLE builder_service(id, desired);
            INSERT INTO builder_service VALUES(1,'running');
            CREATE TABLE run(outcome);
            CREATE TABLE claim(released_at);
            CREATE TABLE run_stop(settled_at);
            CREATE TABLE mate_turn(state);
            CREATE TABLE chat_turn(state);
            CREATE TABLE thread_turn(status);
            CREATE TABLE direct_chat_turn(status);
            ATTACH DATABASE '\(path).terminals.sqlite' AS terminals;
            CREATE TABLE terminals.live_terminal(console_pid);
            """)
        try #require(ComputerUseConsole.owned(path, S_IFREG, 0o022))
        try #require(ComputerUseConsole.owned(path + ".terminals.sqlite", S_IFREG, 0o022))
        var stops = 0
        func refresh() -> Bool {
            LocalDaemonBootstrapper.withIdleDaemon(console, bundled: "1.1.0", managed: true) {
                stops += 1
                return sqlite3_exec(db, "BEGIN IMMEDIATE", nil, nil, nil) == SQLITE_BUSY
            }
        }
        #expect(refresh())
        for sql in ["INSERT INTO run VALUES(NULL)", "INSERT INTO chat_turn VALUES('running')",
                    "INSERT INTO terminals.live_terminal VALUES(42)", "UPDATE service_lifecycle SET state='draining'",
                    "UPDATE builder_service SET desired='stopped'", "UPDATE console_instance SET key_epoch='other'"] {
            try write(sql)
            #expect(!refresh())
            try write("""
                DELETE FROM run; DELETE FROM chat_turn; DELETE FROM terminals.live_terminal;
                UPDATE service_lifecycle SET state='started'; UPDATE builder_service SET desired='running';
                UPDATE console_instance SET key_epoch='\(epoch)';
                """)
        }
        #expect(stops == 1)
        #expect(refresh())
    }

    @Test("ToolrollCLIShim installs safely, refuses DMG mounts, symlinks, and foreign files")
    func toolrollCLIShimSafetyAndIdempotency() throws {
        let fm = FileManager.default
        let root = fm.temporaryDirectory.appendingPathComponent("toolroll-cli-shim-\(UUID().uuidString)")
        try fm.createDirectory(at: root, withIntermediateDirectories: true)
        defer { try? fm.removeItem(at: root) }

        let home = root.appendingPathComponent("home").path
        let app = root.appendingPathComponent("Applications/Toolroll.app")
        let launcher = app.appendingPathComponent("Contents/Resources/bin/toolroll")
        try fm.createDirectory(at: launcher.deletingLastPathComponent(), withIntermediateDirectories: true)
        try "#!/bin/sh\necho ok\n".write(to: launcher, atomically: true, encoding: .utf8)
        try fm.setAttributes([.posixPermissions: 0o755], ofItemAtPath: launcher.path)

        let dmgRefusal = ToolrollCLIShim.install(bundleURL: URL(fileURLWithPath: "/Volumes/Toolroll 0.9.272/Toolroll.app"), home: home, envPATH: "/usr/bin")
        #expect(dmgRefusal == .refused("Move Toolroll.app to Applications first, then install the CLI."))

        let first = ToolrollCLIShim.install(bundleURL: app, home: home, envPATH: "/usr/bin")
        let expectedPath = "\(home)/.local/bin/toolroll"
        #expect(first == .installed(path: expectedPath, pathAlreadyConfigured: false, shadowedBy: nil))
        #expect(ToolrollCLIShim.isInstalled(home: home) == true)

        let second = ToolrollCLIShim.install(bundleURL: app, home: home, envPATH: "\(home)/.local/bin:/usr/bin")
        #expect(second == .installed(path: expectedPath, pathAlreadyConfigured: true, shadowedBy: nil))

        let earlierBin = root.appendingPathComponent("homebrew-bin")
        try fm.createDirectory(at: earlierBin, withIntermediateDirectories: true)
        let earlierCLI = earlierBin.appendingPathComponent("toolroll")
        try "#!/bin/sh\necho old\n".write(to: earlierCLI, atomically: true, encoding: .utf8)
        try fm.setAttributes([.posixPermissions: 0o755], ofItemAtPath: earlierCLI.path)
        let shadowed = ToolrollCLIShim.install(bundleURL: app, home: home, envPATH: "\(earlierBin.path):\(home)/.local/bin:/usr/bin")
        #expect(shadowed == .installed(path: expectedPath, pathAlreadyConfigured: true, shadowedBy: earlierCLI.path))

        try "#!/bin/sh\necho foreign\n".write(toFile: expectedPath, atomically: true, encoding: .utf8)
        let foreign = ToolrollCLIShim.install(bundleURL: app, home: home, envPATH: "/usr/bin")
        if case .refused(let reason) = foreign {
            #expect(reason.contains("wasn’t created by Toolroll"))
        } else {
            Issue.record("Expected refusal on foreign file, got \(foreign)")
        }

        try fm.removeItem(atPath: expectedPath)
        try fm.createSymbolicLink(atPath: expectedPath, withDestinationPath: "/usr/bin/true")
        let symlink = ToolrollCLIShim.install(bundleURL: app, home: home, envPATH: "/usr/bin")
        if case .refused(let reason) = symlink {
            #expect(reason.contains("symlink already exists"))
        } else {
            Issue.record("Expected refusal on symlink, got \(symlink)")
        }
    }

    @Test("DiffReviewEngine parses unified git diffs with line numbers and formats multi-file line-range review batches")
    func diffReviewEngineParsesUnifiedDiffAndFormatsBatch() {
        let patch = """
        diff --git a/src/auth.ts b/src/auth.ts
        index 1111111..2222222 100644
        --- a/src/auth.ts
        +++ b/src/auth.ts
        @@ -10,3 +10,4 @@ export function refresh() {
         const now = Date.now();
        -return oldToken();
        +if (!token) return null;
        +return renew(token, now);
        diff --git a/src/ui.swift b/src/ui.swift
        new file mode 100644
        --- /dev/null
        +++ b/src/ui.swift
        @@ -0,0 +1,2 @@
        +let title = "Toolroll"
        +print(title)
        """

        let files = DiffReviewEngine.parseUnifiedDiff(patch)
        #expect(files.count == 2)
        #expect(files[0].path == "src/auth.ts")
        #expect(files[0].added == 2)
        #expect(files[0].removed == 1)
        #expect(files[0].hunks.count == 1)
        #expect(files[0].hunks[0].lines.count == 4)
        #expect(files[0].hunks[0].lines[2].newLine == 11)
        #expect(files[0].hunks[0].lines[3].newLine == 12)
        #expect(files[1].path == "src/ui.swift")
        #expect(files[1].added == 2)

        let snippet = DiffReviewEngine.extractSnippet(from: files[0].hunks[0].lines, startLine: 11, endLine: 12)
        #expect(snippet?.contains("if (!token) return null;") == true)
        #expect(snippet?.contains("return renew(token, now);") == true)

        let c1 = InlineDiffComment(path: "src/auth.ts", line: 12, endLine: 11, snippet: snippet, text: "Check expiry before renew.")
        let c2 = InlineDiffComment(path: "src/ui.swift", line: 1, text: "Use localized string.")
        #expect(c1.lineRangeLabel == "11-12")
        #expect(c1.covers(line: 11) && c1.covers(line: 12) && !c1.covers(line: 13))
        #expect(c2.lineRangeLabel == "1")

        let prompt = DiffReviewEngine.formatBatchPrompt(comments: [c1, c2])
        #expect(prompt.contains("1. `src/auth.ts:11-12`"))
        #expect(prompt.contains("Check expiry before renew."))
        #expect(prompt.contains("2. `src/ui.swift:1`"))
        #expect(prompt.contains("Use localized string."))
    }

    @Test("LocalDaemonStartCoordinator serializes concurrent starts and reuses a live slow child")
    func localDaemonCoordinatorSerializesAndReusesLiveChild() async throws {
        actor Counter {
            var runs = 0
            var reused = 0
            func begin(existingChild: Process?) -> Int {
                runs += 1
                if existingChild != nil { reused += 1 }
                return runs
            }
        }
        let counter = Counter()
        let coordinator = LocalDaemonStartCoordinator { _, _, _, _, existingChild, existingLog in
            let runIndex = await counter.begin(existingChild: existingChild)
            if runIndex == 1 {
                try? await Task.sleep(for: .milliseconds(80))
                let child = Process()
                child.executableURL = URL(fileURLWithPath: "/bin/sleep")
                child.arguments = ["30"]
                try? child.run()
                return (
                    LocalDaemonBootstrapResult(
                        connected: false,
                        credentials: nil,
                        process: child,
                        message: "Local engine is still starting…",
                        logPath: "/tmp/test-daemon.log"
                    ),
                    child,
                    "/tmp/test-daemon.log"
                )
            }
            return (
                LocalDaemonBootstrapResult(
                    connected: true,
                    credentials: nil,
                    process: existingChild,
                    message: "Connected",
                    logPath: existingLog
                ),
                existingChild,
                existingLog
            )
        }

        async let first = coordinator.startAndConnect(timeoutSeconds: 2)
        async let second = coordinator.startAndConnect(timeoutSeconds: 2)
        async let third = coordinator.startAndConnect(timeoutSeconds: 2)
        let (r1, r2, r3) = await (first, second, third)
        #expect(await counter.runs == 1)
        #expect(r1.process != nil && r1.process === r2.process && r2.process === r3.process)
        #expect(r1.process?.isRunning == true)

        let followup = await coordinator.startAndConnect(timeoutSeconds: 2)
        #expect(await counter.runs == 2)
        #expect(await counter.reused == 1)
        #expect(followup.connected == true)
        #expect(followup.process === r1.process)

        await coordinator.terminateTrackedChild()
        #expect(r1.process?.isRunning == false)
    }
}
