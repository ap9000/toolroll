import Foundation
import Testing
import ToolrollShared
@testable import ToolrollCore

@Suite("Roadmap Slice 2 & Swipe to Decide Core")
struct RoadmapAndDeckTests {
    private static func jsonData<T: Encodable>(_ value: T) -> Data {
        try! JSONEncoder().encode(value)
    }

    private static func mutatedOK(itemId: String? = "rm-1", version: Int? = 2) -> Data {
        jsonData(RoadmapMutatedResponse(
            version: 1,
            ok: true,
            error: nil,
            message: nil,
            itemId: itemId,
            itemVersion: version,
            seq: 15,
            affected: 1,
            replayed: false
        ))
    }

    @Test("Roadmap client fetches server-grouped boards, paginates _group cursors, attaches PUT mutation key, and encodes explicit null on clear")
    func roadmapClientRoundTrip() async throws {
        let groupedBoard = RoadmapBoardResponse(
            version: 1,
            board: RoadmapBoardSummary(id: "global", repo: nil, name: "Roadmap", agentInboxColumnId: "inbox", statusSync: false),
            columns: DemoFixtures.roadmapBoard.columns.map {
                RoadmapColumnView(id: $0.id, name: $0.name, role: $0.role, wipLimit: $0.wipLimit, position: $0.position, totalCount: $0.totalCount, shownCount: 0, hasMore: false, nextCursor: nil, items: [])
            },
            groups: [
                RoadmapGroupView(
                    id: "3",
                    name: "High",
                    role: nil,
                    wipLimit: nil,
                    isColumn: false,
                    totalCount: 2,
                    shownCount: 1,
                    hasMore: true,
                    nextCursor: "cur-high-1",
                    items: [DemoFixtures.roadmapCards[0]]
                ),
            ],
            projects: DemoFixtures.roadmapProjects,
            latestSeq: 12,
            canEdit: true,
            totalCount: 2,
            shownCount: 1
        )
        let page2 = RoadmapColumnPageResponse(
            version: 1,
            boardId: "global",
            columnId: "3",
            items: [DemoFixtures.roadmapCards[1]],
            totalCount: 2,
            hasMore: false,
            nextCursor: nil
        )

        let server = StubServer { req, _ in
            if req.method == "GET" && req.path == "/engine/roadmap" {
                return StubReply(status: 200, body: Self.jsonData(groupedBoard), headers: ["Content-Type": "application/json"])
            }
            if req.method == "GET" && req.path == "/engine/roadmap/column/_group" {
                return StubReply(status: 200, body: Self.jsonData(page2), headers: ["Content-Type": "application/json"])
            }
            return StubReply(status: 200, body: Self.mutatedOK(), headers: ["Content-Type": "application/json"])
        }
        let port = StubRegistry.register(server)
        let client = ToolrollClient(localSession: .stub(port: port, key: "mut-key-9", csrf: "csrf-9"), session: StubURLProtocol.session())

        var query = RoadmapBoardQuery()
        query.groupBy = "priority"
        query.sort = "due"
        query.showCompleted = "hide"
        query.showSubItems = false
        query.hasLinks = "needs-you"

        let board = try await client.fetchRoadmapBoard(query: query)
        #expect(board.groups?.count == 1)
        #expect(board.groups?.first?.hasMore == true)

        let fetchedPage = try await client.fetchRoadmapColumnPage(
            columnId: "3",
            groupKey: "3",
            query: query,
            cursor: "cur-high-1"
        )
        #expect(fetchedPage.items.map(\.id) == ["rm-2"])

        _ = try await client.updateRoadmapItem(
            id: "rm-1",
            version: 2,
            assignee: .clear,
            dueAt: .clear,
            repo: .clear
        )

        let spec = RoadmapSavedViewSpec(
            display: RoadmapDisplayOptions(
                layout: "list",
                grouping: "priority",
                groupLabelKey: "area",
                subGrouping: "none",
                ordering: "due",
                orderCompletedByRecency: false,
                showCompleted: "all",
                showSubItems: true,
                showEmptyGroups: false,
                properties: ["id", "status", "priority"]
            ),
            filter: RoadmapFilterSpec(priorities: [3])
        )
        _ = try await client.saveRoadmapView(RoadmapViewSaveRequest(boardId: "global", name: "High due", shared: true, spec: spec))

        let reqs = server.requests
        #expect(reqs.count == 4)
        #expect(reqs[0].query?.contains("groupBy=priority") == true)
        #expect(reqs[0].query?.contains("sort=due") == true)
        #expect(reqs[0].query?.contains("showCompleted=hide") == true)
        #expect(reqs[0].query?.contains("showSubItems=0") == true)
        #expect(reqs[0].query?.contains("hasLinks=needs-you") == true)

        #expect(reqs[1].path == "/engine/roadmap/column/_group")
        #expect(reqs[1].query?.contains("groupKey=3") == true)
        #expect(reqs[1].query?.contains("cursor=cur-high-1") == true)

        let patchObj = try #require(JSONSerialization.jsonObject(with: Data(reqs[2].body.utf8)) as? [String: Any])
        #expect(patchObj["assignee"] is NSNull)
        #expect(patchObj["dueAt"] is NSNull)
        #expect(patchObj["repo"] is NSNull)
        #expect(reqs[2].header("x-toolroll-key") == "mut-key-9")

        #expect(reqs[3].method == "PUT")
        #expect(reqs[3].path == "/engine/roadmap/views")
        #expect(reqs[3].header("x-toolroll-key") == "mut-key-9")
        #expect(reqs[3].header("x-toolroll-act") == "in-place")
    }

    @Test("SSE parses room=roadmap and room=roadmap:proj:<id> and routes them to .roadmap")
    func roadmapSSEStream() async throws {
        #expect(LiveRoomRoute.of(.change(room: "roadmap")) == .roadmap("global"))
        #expect(LiveRoomRoute.of(.change(room: "roadmap:proj:0123456789abcdef")) == .roadmap("proj:0123456789abcdef"))

        let streamBody = [
            "event: hello\ndata: {\"incarnation\":\"r1\",\"tick\":15000}\n\n",
            "event: change\ndata: {\"room\":\"roadmap\",\"seq\":10}\n\n",
            "event: change\ndata: {\"room\":\"roadmap:proj:0123456789abcdef\",\"seq\":11}\n\n",
        ].joined()
        let server = StubServer { _, _ in
            StubReply(status: 200, body: Data(streamBody.utf8), headers: ["Content-Type": "text/event-stream"])
        }
        let port = StubRegistry.register(server)
        let client = ToolrollClient(localSession: .stub(port: port), session: StubURLProtocol.session())

        var routes: [LiveRoomRoute] = []
        for await signal in await client.streamLive(rooms: ["roadmap", "roadmap:proj:0123456789abcdef"]) {
            if let route = LiveRoomRoute.of(signal) { routes.append(route) }
        }
        #expect(routes == [.roadmap("global"), .roadmap("proj:0123456789abcdef")])
        #expect(server.requests.first?.query == "room=roadmap&room=roadmap:proj:0123456789abcdef")
    }

    @Test("CommandPaletteEngine exposes Roadmap and Decide Deck actions and searches Roadmap cards")
    func commandPaletteRoadmapActions() {
        let items = CommandPaletteEngine.buildItems(
            rows: DemoFixtures.workRows.rows,
            selectedTaskId: nil,
            presence: DemoFixtures.presence,
            candidates: [],
            profiles: [],
            activeProfileName: nil,
            terminalControlling: false,
            roadmapCards: DemoFixtures.roadmapCards,
            selectedRoadmapItemId: "rm-1",
            roadmapCanEdit: true,
            decideDeckEnabled: true,
            decideDeckCount: 3
        )
        #expect(items.contains(where: { $0.action == .newRoadmapItem }))
        #expect(items.contains(where: { $0.action == .turnRoadmapItemIntoTask(itemId: "rm-1") }))
        #expect(items.contains(where: { $0.action == .filterRoadmap }))
        #expect(items.contains(where: { $0.action == .toggleRoadmapLayout }))
        #expect(items.contains(where: { $0.action == .openDecideDeck }))

        let filtered = CommandPaletteEngine.filter(items: items, query: "webhook retry")
        #expect(filtered.first?.action == .selectRoadmapItem(itemId: "rm-1"))

        let roItems = CommandPaletteEngine.buildItems(
            rows: [],
            selectedTaskId: nil,
            presence: DemoFixtures.presence,
            candidates: [],
            profiles: [],
            activeProfileName: nil,
            terminalControlling: false,
            roadmapCards: [],
            selectedRoadmapItemId: "rm-1",
            roadmapCanEdit: false,
            decideDeckEnabled: false,
            decideDeckCount: 0
        )
        #expect(!roItems.contains(where: { $0.action == .newRoadmapItem }))
        #expect(!roItems.contains(where: { $0.action == .turnRoadmapItemIntoTask(itemId: "rm-1") }))
        #expect(!roItems.contains(where: { $0.action == .openDecideDeck }))
    }

    @Test("RoadmapUndoCoordinator uses Foundation UndoManager for ⌘Z undo and ⇧⌘Z redo with inline status text")
    @MainActor
    func roadmapNativeUndoManager() async throws {
        let server = StubServer { req, _ in
            if req.method == "GET" && req.path == "/engine/roadmap" {
                return StubReply(status: 200, body: Self.jsonData(DemoFixtures.roadmapBoard), headers: ["Content-Type": "application/json"])
            }
            return StubReply(status: 200, body: Self.mutatedOK(), headers: ["Content-Type": "application/json"])
        }
        let port = StubRegistry.register(server)
        let client = ToolrollClient(localSession: .stub(port: port), session: StubURLProtocol.session())

        let controller = RoadmapController()
        controller.configure(client: client, isDemo: false, viewerName: "alex", originURL: "http://127.0.0.1:\(port)")
        await controller.reloadBoard()

        let moved = await controller.moveItem(itemId: "rm-1", toColumnId: "next_up")
        #expect(moved == true)
        #expect(controller.undoCoordinator.canUndo == true)
        #expect(controller.statusLine?.contains("⌘Z to undo") == true)

        func moves(_ count: Int) async throws -> [[String: Any]] {
            let end = ContinuousClock.now + .seconds(10)
            while true {
                let bodies = server.requests
                    .filter { $0.method == "POST" && $0.path == "/engine/roadmap/items/rm-1/move" }
                    .compactMap { try? JSONSerialization.jsonObject(with: Data($0.body.utf8)) as? [String: Any] }
                if bodies.count >= count {
                    try #require(bodies.count == count)
                    return bodies
                }
                try #require(ContinuousClock.now < end, "Only \(bodies.count) of \(count) moves were sent")
                try await Task.sleep(for: .milliseconds(5))
            }
        }

        let didUndo = controller.undoCoordinator.undo()
        #expect(didUndo == true)
        let moveBodies = try await moves(2)
        #expect(moveBodies[0]["columnId"] as? String == "next_up")
        #expect(moveBodies[1]["columnId"] as? String == "inbox")

        #expect(controller.undoCoordinator.canRedo == true)
        let didRedo = controller.undoCoordinator.redo()
        #expect(didRedo == true)
        let moveBodiesAfterRedo = try await moves(3)
        #expect(moveBodiesAfterRedo[2]["columnId"] as? String == "next_up")
    }

    @Test("Mac matches web Roadmap shortcuts while preserving Mac app and window menu shortcuts")
    func roadmapKeymapParityWithWeb() throws {
        let thisFile = URL(fileURLWithPath: #filePath)
        let repoRoot = thisFile
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .deletingLastPathComponent()
        let tsPath = repoRoot.appendingPathComponent("src/keymap-roadmap.ts")
        let source = try String(contentsOf: tsPath, encoding: .utf8)

        let pattern = try NSRegularExpression(pattern: #"keys:\s*"([^"]+)".*?web:\s*\{\s*kind:\s*"([^"]+)"(?:,\s*action:\s*"([^"]+)")?"#)
        let range = NSRange(source.startIndex..<source.endIndex, in: source)
        let matches = pattern.matches(in: source, range: range)
        #expect(matches.count >= 35)

        let swiftByKey = Dictionary(uniqueKeysWithValues: RoadmapKeymap.allBindings.map { ($0.keys, $0.resolution) })
        var expectedMacKeys = Set<String>()
        for m in matches {
            let webKey = String(source[Range(m.range(at: 1), in: source)!])
            let kind = String(source[Range(m.range(at: 2), in: source)!])
            let action = m.range(at: 3).location != NSNotFound ? String(source[Range(m.range(at: 3), in: source)!]) : nil
            if kind == "search" {
                #expect(webKey == "Cmd+K")
                continue
            }
            if action == "toggle-inspector" {
                #expect(webKey == "Cmd+I")
                continue
            }
            let key: String
            switch action {
            case "copy-id":
                #expect(webKey == "Cmd+.")
                key = "Shift+Cmd+."
            case "toggle-layout":
                #expect(webKey == "Cmd+B")
                key = "v"
            case "due":
                #expect(webKey == "Cmd+D")
                key = "Shift+D"
            case "comment":
                #expect(webKey == "Cmd+M")
                key = "Shift+C"
            default:
                key = webKey
            }
            expectedMacKeys.insert(key)

            let swiftRes = swiftByKey[key]
            #expect(swiftRes != nil, "Mac keymap missing key '\(key)' from src/keymap-roadmap.ts")
            if kind == "help" {
                #expect(swiftRes == .help)
            } else if let action {
                #expect(swiftRes == .action(RoadmapShortcutAction(rawValue: action)!))
            }
        }
        #expect(Set(swiftByKey.keys) == expectedMacKeys)

        var state = RoadmapKeymap.State()
        #expect(state.resolve(RoadmapKeyInput(key: "g")) == .pendingChord("g"))
        #expect(state.resolve(RoadmapKeyInput(key: "b")) == .action(.goNext))
        #expect(state.resolve(RoadmapKeyInput(key: "m")) == .pendingChord("m"))
        #expect(state.resolve(RoadmapKeyInput(key: "b")) == .action(.depBlockedBy))
        #expect(state.resolve(RoadmapKeyInput(key: "f", shift: true)) == .action(.filterClearLast))
        #expect(state.resolve(RoadmapKeyInput(key: "f", shift: true, option: true)) == .action(.filterClearAll))
        #expect(state.resolve(RoadmapKeyInput(key: "v")) == .action(.toggleLayout))
        #expect(state.resolve(RoadmapKeyInput(key: "c", shift: true)) == .action(.comment))
        #expect(state.resolve(RoadmapKeyInput(key: "d", shift: true)) == .action(.due))
        #expect(state.resolve(RoadmapKeyInput(key: "b", command: true)) == .unhandled)
        #expect(state.resolve(RoadmapKeyInput(key: "i", command: true)) == .unhandled)
        #expect(state.resolve(RoadmapKeyInput(key: "k", command: true)) == .unhandled)
        #expect(state.resolve(RoadmapKeyInput(key: "m", command: true)) == .unhandled)
        #expect(state.resolve(RoadmapKeyInput(key: "d", command: true)) == .unhandled)
        #expect(state.resolve(RoadmapKeyInput(key: ".", command: true)) == .unhandled)
        #expect(state.resolve(RoadmapKeyInput(key: ".", command: true, shift: true)) == .action(.copyId))
        #expect(state.resolve(RoadmapKeyInput(key: ">", command: true, shift: true)) == .action(.copyId))
        #expect(state.resolve(RoadmapKeyInput(key: ",", command: true, shift: true)) == .action(.copyUrl))
    }

    @Test("RoadmapController persists layout, view, query, collapsed groups, and selection per workspace")
    @MainActor
    func roadmapPersistsViewStatePerWorkspace() throws {
        let suiteName = "com.toolroll.tests.roadmap.persist.\(UUID().uuidString)"
        let defaults = try #require(UserDefaults(suiteName: suiteName))
        defer { defaults.removePersistentDomain(forName: suiteName) }

        let first = RoadmapController(defaults: defaults)
        first.configure(client: nil, isDemo: false, viewerName: "alex", originURL: "http://127.0.0.1:4100", workspaceId: "ws-1")
        first.layout = .list
        first.activeViewId = "view-priority"
        var customQuery = RoadmapBoardQuery(boardId: "proj:alpha")
        customQuery.priorities = [3]
        customQuery.sort = "due"
        customQuery.groupBy = "priority"
        customQuery.showEmptyGroups = false
        customQuery.limit = 1
        first.query = customQuery
        first.toggleCollapsedGroup("done")
        first.selectedItemId = "rm-2"

        let reopened = RoadmapController(defaults: defaults)
        reopened.configure(client: nil, isDemo: false, viewerName: "alex", originURL: "http://127.0.0.1:4100", workspaceId: "ws-1")
        #expect(reopened.layout == .list)
        #expect(reopened.activeViewId == "view-priority")
        #expect(reopened.query.boardId == "proj:alpha")
        #expect(reopened.query.limit == nil)
        #expect(reopened.query.priorities == [3])
        #expect(reopened.query.sort == "due")
        #expect(reopened.query.groupBy == "priority")
        #expect(reopened.query.showEmptyGroups == false)
        #expect(reopened.collapsedGroups == ["done"])
        #expect(reopened.selectedItemId == "rm-2")
        #expect(reopened.focusedItemId == "rm-2")

        for (account, workspace) in [("sam", "ws-1"), ("alex", "ws-2")] {
            reopened.configure(client: nil, isDemo: false, viewerName: account, originURL: "http://127.0.0.1:4100", workspaceId: workspace)
            #expect(reopened.selectedItemId == nil && reopened.layout == .board)
        }
        reopened.configure(client: nil, isDemo: false, viewerName: "alex", originURL: "http://127.0.0.1:4100")
        reopened.layout = .list
        let unknown = RoadmapController(defaults: defaults)
        unknown.configure(client: nil, isDemo: false, viewerName: "alex", originURL: "http://127.0.0.1:4100")
        #expect(unknown.layout == .board)
        reopened.configure(client: nil, isDemo: false, viewerName: "sam", originURL: "http://127.0.0.1:4100", workspaceId: "ws-2")
        #expect(reopened.layout == .board)
        #expect(reopened.activeViewId == nil)
        #expect(reopened.query.boardId == "global")
        #expect(reopened.collapsedGroups.isEmpty)
        #expect(reopened.selectedItemId == nil)
    }

    @Test("Decide Deck enforces every never-by-swipe-alone rule, defaults opt-in off, ignores trackpad momentum, and holds 4s for ⌘Z undo")
    func decideDeckPolicyAndUndoHold() {
        let suiteName = "com.toolroll.tests.decide.\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: suiteName)!
        defer { defaults.removePersistentDomain(forName: suiteName) }

        #expect(DecideDeckPreferences.isEnabled(defaults: defaults) == false)
        DecideDeckPreferences.setEnabled(true, defaults: defaults)
        #expect(DecideDeckPreferences.isEnabled(defaults: defaults) == true)

        func card(
            kind: String = "approve-plan",
            swipeAllowed: Bool = true,
            requiresAuth: String = "none",
            isPaid: Bool = false,
            hasSecurityFinding: Bool = false,
            alreadyAnswered: Bool = false,
            hasUnansweredRequiredQuestion: Bool = false,
            destructive: Bool = false,
            tone: String = "primary",
            opensPrompt: String = "none"
        ) -> DecideCard {
            DecideCard(
                id: "c-1",
                kind: kind,
                source: "task",
                title: "Test card",
                age: "1m",
                href: "/t/t-1",
                chip: "Plan ready",
                chipTone: "needs",
                swipeAllowed: swipeAllowed,
                requiresAuth: requiresAuth,
                mainChoice: DecideChoice(
                    id: "main",
                    label: "Approve",
                    tone: tone,
                    destructive: destructive,
                    swipeAllowed: swipeAllowed,
                    requiresAuth: requiresAuth,
                    opensPrompt: opensPrompt,
                    actKind: "approve-plan",
                    taskId: "t-1",
                    digest: "d1",
                    withAcceptance: false
                ),
                otherChoices: [],
                upChoice: nil,
                taskId: "t-1",
                isPaid: isPaid,
                hasSecurityFinding: hasSecurityFinding,
                alreadyAnswered: alreadyAnswered,
                hasUnansweredRequiredQuestion: hasUnansweredRequiredQuestion
            )
        }

        #expect(DecideDeckPolicy.evaluate(card: card(), direction: .right).allowed == true)
        for kind in ["step", "gate-review", "release", "finding", "unknown"] {
            #expect(!DecideDeckPolicy.evaluate(card: card(kind: kind), direction: .right).allowed)
        }
        #expect(DecideDeckPolicy.evaluate(card: card(destructive: true), direction: .right).blockCode == "destructive")
        #expect(DecideDeckPolicy.evaluate(card: card(tone: "danger"), direction: .right).blockCode == "destructive")
        #expect(DecideDeckPolicy.evaluate(card: card(isPaid: true), direction: .right).blockCode == "paid")
        #expect(DecideDeckPolicy.evaluate(card: card(hasSecurityFinding: true), direction: .right).blockCode == "security-finding")
        #expect(DecideDeckPolicy.evaluate(card: card(alreadyAnswered: true), direction: .right).blockCode == "already-answered")
        #expect(DecideDeckPolicy.evaluate(card: card(hasUnansweredRequiredQuestion: true), direction: .right).blockCode == "unanswered-required")
        #expect(DecideDeckPolicy.evaluate(card: card(requiresAuth: "password"), direction: .right).blockCode == "auth-required")
        #expect(DecideDeckPolicy.evaluate(card: card(opensPrompt: "passkey"), direction: .right).blockCode == "auth-required")

        let t0 = Date(timeIntervalSince1970: 1_700_000_000)
        var buffer = DecideUndoHoldBuffer()
        let okCard = card()
        buffer.stage(card: okCard, choice: okCard.mainChoice!, direction: .right, now: t0, undoWindowSeconds: 4.0)
        #expect(buffer.takeIfDue(at: t0.addingTimeInterval(3.9)) == nil)
        let undone = buffer.undo()
        #expect(undone?.card.id == okCard.id)
        #expect(buffer.takeIfDue(at: t0.addingTimeInterval(10.0)) == nil)

        buffer.stage(card: okCard, choice: okCard.mainChoice!, direction: .right, now: t0, undoWindowSeconds: 4.0)
        let due = buffer.takeIfDue(at: t0.addingTimeInterval(4.1))
        #expect(due?.card.id == okCard.id)

        var swipe = TrackpadSwipeAccumulator()
        #expect(swipe.record(phase: .began, deltaX: 30, deltaY: 0, isMomentum: false) == nil)
        #expect(swipe.record(phase: .changed, deltaX: 200, deltaY: 0, isMomentum: true) == nil)
        #expect(swipe.horizontalDelta == 30)
        #expect(swipe.record(phase: .changed, deltaX: 110, deltaY: 2, isMomentum: false) == nil)
        #expect(swipe.record(phase: .ended, deltaX: 0, deltaY: 0, isMomentum: false) == .right)

        let endings: [(DecideCard, UInt64, DecideSwipeDirection?)] = [
            (okCard, 1, .right), (card(isPaid: true), 1, nil), (okCard, 2, nil)
        ]
        for (finish, session, expected) in endings {
            _ = swipe.record(card: okCard, session: 1, phase: .began, deltaX: 150, deltaY: 0, isMomentum: false)
            let action = swipe.record(card: finish, session: session, phase: .ended, deltaX: 0, deltaY: 0, isMomentum: false)
            #expect(action == expected)
            #expect(!swipe.active)
        }
    }

    @Test("DecideUndoHoldBuffer retains independent Undo windows across multiple swipes (LIFO and targeted undo)")
    func decideUndoBufferIndependentWindows() {
        let cardA = DemoFixtures.decideDeck.cards[0]
        let cardB = DemoFixtures.decideDeck.cards[1]
        let t0 = Date(timeIntervalSince1970: 1_700_000_000)

        var buffer = DecideUndoHoldBuffer()
        let stagedA = buffer.stage(card: cardA, choice: cardA.mainChoice!, direction: .right, now: t0, undoWindowSeconds: 4.0)
        let stagedB = buffer.stage(card: cardB, choice: cardB.mainChoice!, direction: .right, now: t0.addingTimeInterval(1.0), undoWindowSeconds: 4.0)
        #expect(stagedA?.card.id == cardA.id)
        #expect(stagedB?.card.id == cardB.id)
        #expect(buffer.count == 2)
        #expect(buffer.queue.map(\.card.id) == [cardA.id, cardB.id])
        #expect(buffer.takeAllDue(at: t0.addingTimeInterval(3.9)).isEmpty)

        let due1 = buffer.takeAllDue(at: t0.addingTimeInterval(4.1))
        #expect(due1.map(\.card.id) == [cardA.id])
        #expect(buffer.queue.map(\.card.id) == [cardB.id])

        let undoneB = buffer.undo()
        #expect(undoneB?.card.id == cardB.id)
        #expect(buffer.isEmpty)

        let a2 = buffer.stage(card: cardA, choice: cardA.mainChoice!, direction: .right, now: t0, undoWindowSeconds: 4.0)!
        _ = buffer.stage(card: cardB, choice: cardB.mainChoice!, direction: .right, now: t0.addingTimeInterval(1.0), undoWindowSeconds: 4.0)!
        #expect(buffer.undo(id: a2.id)?.card.id == cardA.id)
        #expect(buffer.queue.map(\.card.id) == [cardB.id])
    }

    @Test("Switching workspaces/accounts cancels pending Decide Deck actions, clears Roadmap undo history, and rejects late responses")
    @MainActor
    func workspaceSwitchIsolatesControllersAndUndo() async throws {
        let serverA = StubServer { req, _ in
            if req.method == "GET" && req.path == "/engine/roadmap" {
                return StubReply(status: 200, body: Self.jsonData(DemoFixtures.roadmapBoard), headers: ["Content-Type": "application/json"])
            }
            if req.method == "GET" && req.path == "/engine/decide/deck" {
                let fastDeck = DecideDeckResponse(
                    version: 1,
                    generatedAt: DemoFixtures.decideDeck.generatedAt,
                    project: nil,
                    projectName: "Workspace A",
                    totalCount: DemoFixtures.decideDeck.cards.count,
                    needsYouCount: 2,
                    roadmapInboxCount: 1,
                    canAct: true,
                    undoWindowMs: 500,
                    room: "workspace",
                    cards: DemoFixtures.decideDeck.cards
                )
                return StubReply(status: 200, body: Self.jsonData(fastDeck), headers: ["Content-Type": "application/json"])
            }
            return StubReply(status: 200, body: Self.mutatedOK(), headers: ["Content-Type": "application/json"])
        }
        let serverB = StubServer { req, _ in
            if req.method == "GET" && req.path == "/engine/roadmap" {
                return StubReply(status: 200, body: Self.jsonData(DemoFixtures.roadmapBoard), headers: ["Content-Type": "application/json"])
            }
            if req.method == "GET" && req.path == "/engine/decide/deck" {
                return StubReply(status: 200, body: Self.jsonData(DemoFixtures.decideDeck), headers: ["Content-Type": "application/json"])
            }
            return StubReply(status: 200, body: Self.mutatedOK(), headers: ["Content-Type": "application/json"])
        }
        let portA = StubRegistry.register(serverA)
        let portB = StubRegistry.register(serverB)
        let clientA = ToolrollClient(localSession: .stub(port: portA, account: "alex"), session: StubURLProtocol.session())
        let clientB = ToolrollClient(localSession: .stub(port: portB, account: "sam"), session: StubURLProtocol.session())

        let suiteName = "com.toolroll.tests.switch.\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: suiteName)!
        defer { defaults.removePersistentDomain(forName: suiteName) }
        let roadmap = RoadmapController(defaults: defaults)
        roadmap.configure(client: clientA, isDemo: false, viewerName: "alex", originURL: "http://127.0.0.1:\(portA)", workspaceId: "ws-a")
        await roadmap.reloadBoard()
        #expect(await roadmap.moveItem(itemId: "rm-1", toColumnId: "next_up") == true)
        #expect(roadmap.undoCoordinator.canUndo == true)

        let decide = DecideDeckController(defaults: defaults)
        decide.configure(client: clientA, isDemo: false, viewerName: "alex", originURL: "http://127.0.0.1:\(portA)", workspaceId: "ws-a")
        await decide.reload()
        decide.jumpTo(index: 1)
        #expect(decide.triggerSwipe(.right, autoFlush: true).allowed == true)
        #expect(decide.pendingCommits.count == 1)

        let writesABeforeSwitch = serverA.requests.filter { $0.method != "GET" }.count

        roadmap.configure(client: clientB, isDemo: false, viewerName: "sam", originURL: "http://127.0.0.1:\(portB)", workspaceId: "ws-b")
        decide.configure(client: clientB, isDemo: false, viewerName: "sam", originURL: "http://127.0.0.1:\(portB)", workspaceId: "ws-b")

        #expect(roadmap.board == nil)
        #expect(roadmap.selectedDetail == nil)
        #expect(roadmap.undoCoordinator.canUndo == false)
        #expect(roadmap.undoCoordinator.undo() == false)
        #expect(decide.pendingCommits.isEmpty)
        #expect(decide.deck == nil)
        #expect(decide.cards.isEmpty)

        try await Task.sleep(for: .milliseconds(650))
        #expect(serverA.requests.filter { $0.method != "GET" }.count == writesABeforeSwitch)
        #expect(serverB.requests.filter { $0.method != "GET" }.isEmpty)
    }

    @Test("Decide Deck Send back always submits approve=0 with a 32-char hex request token and refuses when saved notes wait")
    @MainActor
    func decideSendBackNeverApprovesRebuild() async throws {
        let server = StubServer { _, _ in
            StubReply(
                status: 200,
                body: Data(#"{"outcome":"done","words":"Sent back. The revision is filed."}"#.utf8),
                headers: ["Content-Type": "application/json"]
            )
        }
        let port = StubRegistry.register(server)
        let client = ToolrollClient(localSession: .stub(port: port), session: StubURLProtocol.session())

        let sendBack = DecideChoice(
            id: "send-back",
            label: "Send back",
            tone: "neutral",
            destructive: false,
            swipeAllowed: true,
            requiresAuth: "none",
            opensPrompt: "note",
            actKind: "send-back-result",
            endpoint: "/r/42/comment",
            taskId: "t-res-1",
            runId: 42,
            batch: "",
            source: "scope-digest-abc",
            withAcceptance: false
        )

        let resultCard = DecideCard(
            id: "task:t-res-1",
            kind: "result",
            source: "needs-you",
            title: "Result ready",
            age: "2m",
            href: "/t/t-res-1",
            chip: "Ready",
            chipTone: "needs",
            swipeAllowed: true,
            requiresAuth: "none",
            otherChoices: [sendBack],
            taskId: "t-res-1",
            isPaid: false,
            hasSecurityFinding: false,
            alreadyAnswered: false,
            hasUnansweredRequiredQuestion: false
        )
        let suite = "com.toolroll.tests.feedback.\(UUID().uuidString)"
        let defaults = try #require(UserDefaults(suiteName: suite))
        defer { defaults.removePersistentDomain(forName: suite) }
        let deck = DecideDeckController(defaults: defaults)
        deck.cards = [resultCard]
        deck.chooseOtherOption(sendBack, autoFlush: false)
        let prompt = try #require(deck.notePrompt)
        let note = String(repeating: "🌱", count: 2_000)
        deck.submitNotePrompt(note: note + "!", autoFlush: false)
        #expect(deck.notePrompt == prompt)
        #expect(deck.pendingCommits.isEmpty)
        deck.submitNotePrompt(note: note, autoFlush: false)
        #expect(deck.pendingCommits.first?.note == note)
        #expect(deck.undoHeldCommit())
        #expect(deck.draft(for: prompt) == note)

        deck.resetSessionState()
        #expect(deck.draft(for: prompt).isEmpty)

        let res = try await client.executeDecideChoice(card: resultCard, choice: sendBack, note: "\u{FEFF} Add timeout coverage ")
        #expect(res.ok == true)
        let req = try #require(server.requests.first)
        #expect(req.method == "POST")
        #expect(req.path == "/r/42/comment")
        let items = URLComponents(string: "http://example.invalid?\(req.body)")?.queryItems ?? []
        let fields = Dictionary(uniqueKeysWithValues: items.map { ($0.name, $0.value ?? "") })
        #expect(fields["approve"] == "0")
        #expect(fields["intent"] == "revise")
        #expect(fields["note"] == "Add timeout coverage")
        #expect(fields["source"] == "scope-digest-abc")
        #expect(fields["batch"] == "")
        let token = fields["request"] ?? ""
        #expect(token.count == 32 && token.allSatisfy { $0.isHexDigit && !$0.isUppercase })

        let withBatch = DecideChoice(
            id: "send-back",
            label: "Send back",
            tone: "neutral",
            destructive: false,
            swipeAllowed: true,
            requiresAuth: "none",
            opensPrompt: "note",
            actKind: "send-back-result",
            endpoint: "/r/42/comment",
            taskId: "t-res-1",
            runId: 42,
            batch: "7,8",
            source: "scope-digest-abc",
            withAcceptance: false
        )
        let blocked = try await client.executeDecideChoice(card: resultCard, choice: withBatch, note: "Extra note")
        #expect(blocked.ok == false)
        #expect(blocked.needsCardOpen == true)
        #expect(server.requests.count == 1)

        let review = TaskReview(run: 42, receipt: "receipt", source: "scope-digest-abc")
        let html = """
        <script type="application/json" id="standing-orders-workspace-data" nonce="x">
        {"view":{"kind":"run","runId":42,"taskId":"t-res-1","comments":[
        {"id":7,"author":"Alex","note":"Round cents","path":"invoice.ts","line":9},
        {"id":18,"author":"Sam","note":"Check totals"}],
        "revisionSeal":{"batch":"7,18","source":"scope-digest-abc"}}}</script>
        """
        let shown = try ToolrollClient.revisionComments(html, taskId: "t-res-1", review: review)
        #expect(shown.first?.line == 9 && shown.last?.note == "Check totals")
        for stale in ["7,18", "scope-digest-abc", "t-res-1"] {
            #expect(throws: ToolrollClientError.self) {
                try ToolrollClient.revisionComments(html.replacingOccurrences(of: stale, with: "changed"), taskId: "t-res-1", review: review)
            }
        }
        let requestID = UUID()
        for note in ["Extra note", ""] {
            _ = try await client.sendBackResult(taskId: "t-res-1", runId: review.run, source: review.source,
                                                note: note, batch: shown.map(\.id), request: note.isEmpty ? UUID() : requestID)
            let sent = try #require(server.requests.last)
            #expect(sent.path == "/r/42/comment" && sent.form["approve"] == "0")
            #expect(sent.form["batch"] == "7,18" && sent.form["source"] == review.source && sent.form["note"] == note)
        }
    }

    @Test("Gated protected-work card consolidates password and two-approvers copy into one message")
    func gatedCardSinglePasswordMessage() {
        let gatedCard = DecideCard(
            id: "task:t-prot",
            kind: "plan",
            source: "needs-you",
            title: "Rotate signing keys",
            age: "2m",
            href: "/t/t-prot",
            chip: "Plan",
            chipTone: "ask",
            facts: ["2 paths", "Protected work"],
            caveats: ["Protected work requires two approvers.", "Needs your password on the task page."],
            swipeAllowed: false,
            blockCode: "auth-required",
            reason: "Protected work — two approvers and your password on the task page.",
            requiresAuth: "password",
            mainChoice: DecideChoice(
                id: "approve",
                label: "Approve",
                tone: "primary",
                destructive: false,
                swipeAllowed: false,
                blockCode: "auth-required",
                reason: "Protected work — two approvers and your password on the task page.",
                requiresAuth: "password",
                opensPrompt: "card",
                actKind: "approve-plan",
                taskId: "t-prot",
                digest: "d-prot",
                withAcceptance: false
            ),
            otherChoices: [],
            upChoice: nil,
            taskId: "t-prot",
            isPaid: false,
            hasSecurityFinding: false,
            alreadyAnswered: false,
            hasUnansweredRequiredQuestion: false
        )

        let pres = DecideCardPresentation.resolve(card: gatedCard)
        #expect(pres.rightVerdict.allowed == false)
        #expect(pres.topBanner == "Protected work — two approvers and your password on the task page.")
        #expect(pres.bannerDismissible == false)
        #expect(pres.visibleFacts == ["2 paths"])
        #expect(pres.visibleCaveats.isEmpty)

        let afterSwipe = DecideCardPresentation.resolve(card: gatedCard, activeBanner: pres.rightVerdict.reason)
        #expect(afterSwipe.topBanner == pres.topBanner)
        #expect(afterSwipe.visibleFacts == ["2 paths"])
        #expect(afterSwipe.visibleCaveats.isEmpty)
    }

    @Test("RoadmapController.loadMore replaces stale group items when server signals reset=true")
    @MainActor
    func roadmapLoadMoreReplacesOnReset() async throws {
        let initialBoard = RoadmapBoardResponse(
            version: 1,
            board: DemoFixtures.roadmapBoard.board,
            columns: [
                RoadmapColumnView(
                    id: "inbox",
                    name: "Inbox",
                    role: "inbox",
                    wipLimit: nil,
                    position: 1000,
                    totalCount: 3,
                    shownCount: 2,
                    hasMore: true,
                    nextCursor: "stale-cur",
                    items: [DemoFixtures.roadmapCards[0], DemoFixtures.roadmapCards[1]]
                ),
            ],
            groups: nil,
            projects: DemoFixtures.roadmapProjects,
            latestSeq: 12,
            canEdit: true,
            totalCount: 3,
            shownCount: 2
        )
        let resetPage = RoadmapColumnPageResponse(
            version: 1,
            boardId: "global",
            columnId: "inbox",
            items: [DemoFixtures.roadmapCards[2], DemoFixtures.roadmapCards[1]],
            totalCount: 3,
            hasMore: true,
            nextCursor: "fresh-cur",
            reset: true
        )

        let server = StubServer { req, _ in
            if req.method == "GET" && req.path == "/engine/roadmap" {
                return StubReply(status: 200, body: Self.jsonData(initialBoard), headers: ["Content-Type": "application/json"])
            }
            if req.method == "GET" && req.path == "/engine/roadmap/column/inbox" {
                return StubReply(status: 200, body: Self.jsonData(resetPage), headers: ["Content-Type": "application/json"])
            }
            return StubReply(status: 200, body: Self.mutatedOK(), headers: ["Content-Type": "application/json"])
        }
        let port = StubRegistry.register(server)
        let client = ToolrollClient(localSession: .stub(port: port), session: StubURLProtocol.session())

        let controller = RoadmapController()
        controller.configure(client: client, isDemo: false, viewerName: "alex", originURL: "http://127.0.0.1:\(port)")
        await controller.reloadBoard()
        let inbox = try #require(controller.displayGroups.first)
        #expect(inbox.items.map(\.id) == ["rm-1", "rm-2"])

        await controller.loadMore(group: inbox)
        let refreshed = try #require(controller.displayGroups.first)
        #expect(refreshed.items.map(\.id) == ["rm-3", "rm-2"])
        #expect(refreshed.nextCursor == "fresh-cur")
    }
}
