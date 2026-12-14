import Foundation
import Testing
import ToolrollShared
@testable import ToolrollCompanionCore

@Suite("Companion Roadmap Slice 3")
struct CompanionRoadmapTests {
    @Test("Roadmap feature flag and board/column/dep requests match the Mac EngineAPI contract")
    func requestEncoding() throws {
        #expect(RoadmapFeature.flag == "roadmap.v1")

        let defaultBoardReq = CompanionRoadmapBoardRequest(groupBy: .column, sort: .manual, orderCompletedByRecency: true, showCompleted: true)
        let defaultEncoded = try JSONEncoder().encode(defaultBoardReq)
        let defaultJson = try JSONSerialization.jsonObject(with: defaultEncoded) as? [String: Any]
        #expect(defaultJson?["boardId"] as? String == "global")
        #expect(defaultJson?["showCompleted"] as? String == "all")

        let restore = CompanionRoadmapUpdateRequest(itemId: "rm-1", version: 3, archived: false, idempotencyKey: "key")
        let restoreJSON = try JSONSerialization.jsonObject(with: JSONEncoder().encode(restore)) as? [String: Any]
        #expect(restoreJSON?["archived"] as? Bool == false)
        #expect(restoreJSON?["version"] as? Int == 3)
        let boardReq = CompanionRoadmapBoardRequest(
            repo: "/repos/alpha",
            q: "timer",
            columns: ["inbox", "next_up"],
            priorities: [1, 2],
            whereLabels: ["area=ios"],
            groupBy: .priority,
            sort: .updated,
            orderCompletedByRecency: true,
            showCompleted: false,
            perColumnLimit: 25
        )
        let encoded = try JSONEncoder().encode(boardReq)
        let json = try JSONSerialization.jsonObject(with: encoded) as? [String: Any]
        #expect(json?["boardId"] as? String == "global")
        #expect(json?["repo"] as? String == "/repos/alpha")
        #expect(json?["q"] as? String == "timer")
        #expect(json?["groupBy"] as? String == "priority")
        #expect(json?["sort"] as? String == "updated")
        #expect(json?["orderCompletedByRecency"] as? Bool == true)
        #expect(json?["showCompleted"] as? String == "hide")
        #expect(json?["perColumnLimit"] as? Int == 25)
        #expect(json?["where"] as? [String] == ["area=ios"])

        let colReq = CompanionRoadmapColumnRequest(
            columnId: "_group",
            groupKey: "priority:2",
            cursor: "opaque-cur",
            limit: 15,
            groupBy: .priority,
            sort: .priority,
            showCompleted: false
        )
        let colData = try JSONEncoder().encode(colReq)
        let colJson = try JSONSerialization.jsonObject(with: colData) as? [String: Any]
        #expect(colJson?["boardId"] as? String == "global")
        #expect(colJson?["columnId"] as? String == "_group")
        #expect(colJson?["groupKey"] as? String == "priority:2")
        #expect(colJson?["cursor"] as? String == "opaque-cur")
        #expect(colJson?["groupBy"] as? String == "priority")
        #expect(colJson?["showCompleted"] as? String == "hide")

        let depReq = CompanionRoadmapDepRequest(
            itemId: "rm-1",
            action: "add",
            otherItemId: "rm-2",
            kind: "blocks",
            idempotencyKey: "00000000-0000-4000-8000-000000000001"
        )
        let depData = try JSONEncoder().encode(depReq)
        let depJson = try JSONSerialization.jsonObject(with: depData) as? [String: Any]
        #expect(depJson?["itemId"] as? String == "rm-1")
        #expect(depJson?["targetItemId"] as? String == "rm-2")
        #expect(depJson?.keys.contains("otherItemId") == false)
        #expect(depJson?["kind"] as? String == "blocks")
        #expect(depJson?["action"] as? String == "add")
    }

    @Test("LiveEventsPolicy routes roadmap room and fits within maxRooms")
    func liveEventsRoadmapRoom() {
        let rooms = LiveEventsPolicy.rooms(task: "t-1", runs: [10, 11, 12, 13], chat: false, roadmap: true)
        #expect(rooms.contains("workspace"))
        #expect(rooms.contains("roadmap"))
        #expect(rooms.contains("task:t-1"))
        #expect(rooms.count <= LiveEventsPolicy.maxRooms)

        // Older Macs don't include roadmap in essential fallback.
        let essential = LiveEventsPolicy.essential(rooms)
        #expect(essential == ["workspace"])

        #expect(LiveEventsPolicy.refresh(for: .change(room: "roadmap")) == .roadmap(boardId: "global"))
        #expect(LiveEventsPolicy.refresh(for: .change(room: "roadmap:custom-1")) == .roadmap(boardId: "custom-1"))
        #expect(LiveEventsPolicy.refresh(for: .gone(room: "roadmap")) == .roadmap(boardId: "global"))
    }

    @Test("CompanionRoadmapDraft validates title, URL, length, and rejects secrets")
    func draftValidation() {
        #expect(CompanionRoadmapDraft.validate(title: "   ", body: "", url: nil) == .failure(.emptyTitle))

        let valid = CompanionRoadmapDraft.validate(
            title: "  Add iPad board drag  ",
            body: "Drag cards between columns",
            url: "https://example.com/issue/42"
        )
        if case .success(let draft) = valid {
            #expect(draft.title == "Add iPad board drag")
            #expect(draft.body == "Drag cards between columns")
            #expect(draft.url == "https://example.com/issue/42")
        } else {
            Issue.record("Expected valid draft")
        }

        let badUrl = CompanionRoadmapDraft.validate(title: "Bad link", body: "", url: "javascript:alert(1)")
        #expect(badUrl == .failure(.invalidURL))

        let secret = CompanionRoadmapDraft.validate(
            title: "Check key",
            body: "Use ghp_1234567890abcdef1234567890abcdef1234",
            url: nil
        )
        #expect(secret == .failure(.looksLikeSecret))
    }

    @Test("CompanionSystemRoute parses roadmap URLs and keeps drafts out of URLs")
    func systemRoutes() {
        #expect(CompanionSystemRoute(url: URL(string: "toolroll://roadmap")!) == .roadmap(draft: nil))
        #expect(CompanionSystemRoute(url: URL(string: "toolroll://roadmap/draft")!) == .roadmapPendingDraft)
        #expect(CompanionSystemRoute(url: URL(string: "toolroll://roadmap/item/rm_abc123")!) == .roadmapItem("rm_abc123"))
        #expect(CompanionSystemRoute(url: URL(string: "toolroll://mac/mac1/roadmap/rm_abc123")!) == .macRoadmapItem(mac: "mac1", item: "rm_abc123"))
        // Query parameters must still be rejected.
        #expect(CompanionSystemRoute(url: URL(string: "toolroll://roadmap?title=injected")!) == nil)

        var queue = CompanionRouteQueue()
        let draft = CompanionRoadmapDraft(title: "Draft item", body: "", url: nil)
        let pushed = queue.push(.roadmap(draft: draft))
        #expect(pushed)
        #expect(queue.draftCount == 1)
    }

    @Test("CompanionRoadmapKeymap resolves Linear iPad shortcuts and g-chords")
    func keyboardShortcuts() {
        var state = CompanionRoadmapKeymap.State()
        let t0 = Date(timeIntervalSince1970: 1_000)

        #expect(state.resolve(.init(key: "j"), now: t0) == .action(.moveDown))
        #expect(state.resolve(.init(key: "k"), now: t0) == .action(.moveUp))
        #expect(state.resolve(.init(key: "b", command: true), now: t0) == .action(.toggleLayout))
        #expect(state.resolve(.init(key: "i", command: true), now: t0) == .action(.toggleInspector))
        #expect(state.resolve(.init(key: "c"), now: t0) == .action(.create))
        #expect(state.resolve(.init(key: "s"), now: t0) == .action(.status))
        #expect(state.resolve(.init(key: "p"), now: t0) == .action(.priority))
        #expect(state.resolve(.init(key: "t"), now: t0) == .action(.promote))
        #expect(state.resolve(.init(key: "?"), now: t0) == .help)

        // Two-key chord: g -> b (go to Next up)
        #expect(state.resolve(.init(key: "g"), now: t0) == .pendingChord("g"))
        #expect(state.resolve(.init(key: "b"), now: t0.addingTimeInterval(0.3)) == .action(.goNext))

        // Expired chord does not fire.
        #expect(state.resolve(.init(key: "g"), now: t0) == .pendingChord("g"))
        #expect(state.resolve(.init(key: "d"), now: t0.addingTimeInterval(1.5)) == .unhandled)
    }

    @Test("CompanionGlance roadmapNextUp obeys showsTitles and scrubs on unpair")
    func widgetGlancePrivacyAndScrub() throws {
        var snap = CompanionSnapshot(
            machineId: "m1",
            deviceId: "d1",
            savedAt: Date(timeIntervalSince1970: 1_700_000_000),
            workspaceLabel: "Studio Mac",
            roadmapNextUp: CompanionSnapshot.RoadmapNextUpSnapshot(
                count: 4,
                items: [
                    .init(id: "rm_1", title: "Secret Launch Plan", priority: 2, project: "alpha", needsYou: true),
                    .init(id: "rm_2", title: "Ship iOS 0.9.163", priority: 1, project: "beta", needsYou: false),
                ]
            )
        )

        // showsTitles = false -> counts only, zero titles/projects in serialized glance.
        let hidden = CompanionGlance(snapshot: snap, showTitles: false)
        #expect(hidden.roadmapNextUp?.count == 4)
        #expect(hidden.roadmapNextUp?.items.allSatisfy { $0.title == nil && $0.project == nil } == true)

        // showsTitles = true -> titles shown, redacted for secrets; visible(locked: true) strips them.
        snap.roadmapNextUp?.items.append(.init(id: "rm_3", title: "Rotate ghp_1234567890abcdef1234567890abcdef1234", priority: 3, project: "sec", needsYou: false))
        let shown = CompanionGlance(snapshot: snap, showTitles: true)
        #expect(shown.roadmapNextUp?.count == 4)
        #expect(shown.roadmapNextUp?.items.first?.title == "Secret Launch Plan")
        #expect(shown.roadmapNextUp?.items.last?.title?.contains("ghp_") == false)

        let locked = shown.visible(locked: true)
        #expect(locked.roadmapNextUp?.count == 4)
        #expect(locked.roadmapNextUp?.items.allSatisfy { $0.title == nil && $0.project == nil } == true)

        // Scrub on unpair removes glance completely.
        let dir = FileManager.default.temporaryDirectory.appendingPathComponent("rm-glance-\(UUID().uuidString)", isDirectory: true)
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: dir) }
        final class MemFlag: CompanionScrubFlag, @unchecked Sendable { var pending = false }
        let store = CompanionGlanceStore(directory: dir)
        let flag = MemFlag()
        #expect(CompanionGlanceWriter.write(shown, files: store, flag: flag) == .written)
        #expect(CompanionGlanceWriter.read(files: store, flag: flag)?.roadmapNextUp?.count == 4)
        #expect(CompanionGlanceWriter.remove(files: store, flag: flag) == .removed)
        #expect(CompanionGlanceWriter.read(files: store, flag: flag) == nil)
    }

    @Test("CompanionShareDraftStore saves and consumes draft once, rejecting expired drafts")
    func shareDraftStore() throws {
        let dir = FileManager.default.temporaryDirectory.appendingPathComponent("rm-share-\(UUID().uuidString)", isDirectory: true)
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: dir) }

        let store = CompanionShareDraftStore(directory: dir)
        let draft = CompanionRoadmapDraft(title: "Shared note", body: "Context", url: "https://example.com")
        let t0 = Date(timeIntervalSince1970: 2_000_000)
        try store.save(draft, now: t0)

        let first = store.consume(now: t0.addingTimeInterval(30))
        #expect(first == draft)
        // Consumed once -> second read is nil.
        #expect(store.consume(now: t0.addingTimeInterval(31)) == nil)

        // Expired draft is rejected and removed.
        try store.save(draft, now: t0)
        #expect(store.consume(now: t0.addingTimeInterval(3600)) == nil)
    }

    @Test("DemoCompanionSource serves grouped Roadmap board and supports mutations")
    func demoRoadmapSource() async throws {
        let demo = DemoCompanionSource(latency: .zero)
        let board = try await demo.roadmapBoard(.init(groupBy: .priority, sort: .priority))
        #expect(board.columns.count >= 4)
        #expect(board.groups != nil)
        #expect(board.totalCount >= 4)

        let created = try await demo.roadmapCreate(.init(title: "New demo item", idempotencyKey: "k-1"))
        #expect(created.ok)
        #expect(created.itemId != nil)
    }

    @Test("RoadmapRequestGuard discards late responses across Mac switch, unpair, and filter changes")
    func requestGuardPreventsCrossMacUnpairAndFilterBleed() {
        var guardState = RoadmapRequestGuard()
        var boardTitle: String? = nil
        var itemTitle: String? = nil
        var notice: String? = nil
        var widgetNextUp: CompanionSnapshot.RoadmapNextUpSnapshot? = nil

        let unfiltered = CompanionRoadmapBoardRequest()
        let filtered = CompanionRoadmapBoardRequest(repo: "/repos/alpha", q: "urgent")

        func sampleBoard(title: String) -> RoadmapBoardResponse {
            RoadmapBoardResponse(
                version: 1,
                board: RoadmapBoardSummary(id: "global", repo: nil, name: "Roadmap", agentInboxColumnId: "inbox", statusSync: false),
                columns: [
                    RoadmapColumnView(
                        id: "next_up", name: "Next up", role: "next_up", wipLimit: nil, position: 2000,
                        totalCount: 1, shownCount: 1, hasMore: false, nextCursor: nil,
                        items: [
                            RoadmapCard(
                                id: "rm-1", version: 1, boardId: "global", columnId: "next_up",
                                repo: "/repos/alpha", projectName: "alpha",
                                schemaId: "idea", title: title, priority: 2,
                                extraLabelsCount: 0, extraTasksCount: 0, needsYou: false,
                                subItemsTotal: 0, subItemsDone: 0, blockedByCount: 0, commentsCount: 0,
                                createdVia: "companion", contentProvenance: "person",
                                actor: RoadmapActor(person: "alex", agent: nil),
                                position: 1000, createdAt: "2026-12-10T00:00:00Z", updatedAt: "2026-12-10T00:00:00Z"
                            )
                        ]
                    )
                ],
                groups: nil, projects: [], latestSeq: 1, canEdit: true, totalCount: 1, shownCount: 1
            )
        }

        // 1. Mac switch: Mac A starts board load, pagination, item read, and a mutation.
        let macABoard = guardState.beginBoardLoad(unfiltered)
        let macAPage = guardState.beginPagination(for: unfiltered)
        let macAItem = guardState.beginItemLoad(id: "rm-1")
        let macAMutation = guardState.beginSessionOperation()
        #expect(macAPage != nil)

        // User switches from Mac A to Mac B -> session resets.
        guardState.resetSession()
        boardTitle = nil
        itemTitle = nil
        notice = nil
        widgetNextUp = nil

        // Mac B loads its own board and colliding item rm-1.
        let macBBoard = guardState.beginBoardLoad(unfiltered)
        let macBItem = guardState.beginItemLoad(id: "rm-1")
        let bResponse = sampleBoard(title: "Mac B Secret")
        if guardState.isCurrent(macBBoard) {
            boardTitle = bResponse.columns.first?.items.first?.title
            widgetNextUp = bResponse.nextUpSnapshot(for: unfiltered)
        }
        if guardState.isCurrent(macBItem) {
            itemTitle = "Mac B Item rm-1"
        }

        // Mac A's delayed responses (success and failure) arrive now -> all must be discarded.
        let aResponse = sampleBoard(title: "Mac A Leak")
        if guardState.isCurrent(macABoard) {
            boardTitle = aResponse.columns.first?.items.first?.title
            widgetNextUp = aResponse.nextUpSnapshot(for: unfiltered)
        }
        if let macAPage, guardState.isCurrent(macAPage) {
            notice = "Mac A pagination error"
        }
        if guardState.isCurrent(macAItem) {
            itemTitle = "Mac A Item rm-1"
        }
        if guardState.isCurrent(macAMutation) {
            notice = "Mac A mutation error"
        }
        #expect(boardTitle == "Mac B Secret")
        #expect(widgetNextUp?.items.first?.title == "Mac B Secret")
        #expect(itemTitle == "Mac B Item rm-1")
        #expect(notice == nil)

        // 2. Unpair while Mac B request is in flight: response arrives after unpair -> cache and widget stay scrubbed.
        let beforeUnpair = guardState.beginBoardLoad(unfiltered)
        let beforeUnpairItem = guardState.beginItemLoad(id: "rm-1")
        guardState.resetSession()
        boardTitle = nil
        itemTitle = nil
        notice = nil
        widgetNextUp = nil

        if guardState.isCurrent(beforeUnpair) {
            boardTitle = bResponse.columns.first?.items.first?.title
            widgetNextUp = bResponse.nextUpSnapshot(for: unfiltered)
            notice = "Should never appear"
        }
        if guardState.isCurrent(beforeUnpairItem) {
            itemTitle = "Should never appear"
        }
        #expect(boardTitle == nil)
        #expect(widgetNextUp == nil)
        #expect(itemTitle == nil)
        #expect(notice == nil)

        // 3. Filter change: unfiltered load + pagination superseded by filtered load; late unfiltered response & failure discarded.
        let slowAll = guardState.beginBoardLoad(unfiltered)
        let slowPage = guardState.beginPagination(for: unfiltered)
        #expect(slowPage != nil)

        let fastFiltered = guardState.beginBoardLoad(filtered)
        // Filtered query should not overwrite the unfiltered Next-up widget snapshot.
        let filteredResp = sampleBoard(title: "Filtered Match")
        if guardState.isCurrent(fastFiltered) {
            boardTitle = filteredResp.columns.first?.items.first?.title
            if let snap = filteredResp.nextUpSnapshot(for: filtered) { widgetNextUp = snap }
        }
        #expect(boardTitle == "Filtered Match")
        #expect(widgetNextUp == nil)

        // Slow unfiltered response and its pagination fail/complete late -> both discarded.
        #expect(!guardState.isCurrent(slowAll))
        #expect(slowPage.map { guardState.isCurrent($0) } == false)
        // Starting pagination for the old filter while the new filter is active is rejected immediately.
        #expect(guardState.beginPagination(for: unfiltered) == nil)
        #expect(guardState.beginPagination(for: filtered) != nil)
    }
}
