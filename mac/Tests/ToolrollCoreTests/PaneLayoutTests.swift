import CoreGraphics
import Foundation
import Testing
@testable import ToolrollCore

@Test("PaneWorkspaceState supports split right/down, zoom, focus cycle, move, and close")
func paneLayoutOperations() throws {
    var workspace = PaneWorkspaceState(initialContent: .activeWork)
    let firstId = workspace.focusedPaneId
    #expect(workspace.allLeaves.count == 1)
    #expect(!workspace.isSplit)
    let closedSingle = workspace.close()
    #expect(!closedSingle)

    let rightPane = workspace.split(axis: .horizontal, newContent: .agentChat(threadId: "chat-1"))
    #expect(workspace.allLeaves.count == 2)
    #expect(workspace.isSplit)
    #expect(workspace.focusedPaneId == rightPane.id)

    let bottomPane = workspace.split(axis: .vertical, newContent: .artifact)
    #expect(workspace.allLeaves.count == 3)
    #expect(workspace.focusedPaneId == bottomPane.id)

    let size = CGSize(width: 1201, height: 801)
    func layout(_ ratios: [UUID: CGFloat]) -> PaneLayout {
        PaneLayout(root: workspace.root, size: size, gap: 1, ratios: ratios)
    }
    let initial = layout([:])
    let column = try #require(initial.nearestDivider(to: bottomPane.id, axis: .horizontal))
    let row = try #require(initial.nearestDivider(to: bottomPane.id, axis: .vertical))
    #expect(initial.nearestDivider(to: firstId, axis: .vertical) == nil)
    let resized = layout([column.id: column.ratio(moving: 32), row.id: row.ratio(moving: -900)])
    #expect(resized.frames[firstId]?.width == 632)
    #expect(resized.frames[rightPane.id]?.height == 160)
    #expect(resized.frames[bottomPane.id]?.height == 640)
    #expect(layout([column.id: 1]).frames[rightPane.id]?.width == 280)
    #expect(layout([:]).frames == initial.frames)

    workspace.toggleZoom()
    #expect(workspace.zoomedPane?.id == bottomPane.id)
    workspace.toggleZoom()
    #expect(workspace.zoomedPane == nil)

    workspace.focusAdjacent(step: 1)
    #expect(workspace.focusedPaneId == firstId)
    workspace.focusAdjacent(step: -1)
    #expect(workspace.focusedPaneId == bottomPane.id)

    let moved = workspace.moveFocused(step: -1)
    #expect(moved)
    #expect(workspace.focusedPaneId == bottomPane.id)
    #expect(workspace.allLeaves.map(\.id) == [firstId, bottomPane.id, rightPane.id])
    #expect(layout([:]).frames[bottomPane.id] == initial.frames[rightPane.id])

    let closedFirst = workspace.close()
    #expect(closedFirst)
    #expect(workspace.allLeaves.count == 2)
    #expect(workspace.allLeaves.contains(where: { $0.id == workspace.focusedPaneId }))
    #expect(layout([column.id: 0.6]).frames[rightPane.id]?.minX == 721)
    #expect(layout([:]).dividers.map(\.id) == [column.id])

    workspace.focus(paneId: firstId)
    #expect(!workspace.canClose(paneId: firstId))
    let closedPrimary = workspace.close(paneId: firstId)
    #expect(!closedPrimary)

    workspace.focus(paneId: rightPane.id)
    workspace.toggleZoom()
    #expect(workspace.zoomedPane?.id == rightPane.id)
    workspace.focusPrimaryWork()
    #expect(workspace.zoomedPane == nil)
    #expect(workspace.focusedPaneId == firstId)

    let staleSplit = workspace.split(paneId: UUID(), axis: .horizontal, newContent: .artifact)
    #expect(workspace.allLeaves.contains(where: { $0.id == staleSplit.id }))
    #expect(workspace.focusedPaneId == staleSplit.id)
    let closedStale = workspace.close()
    #expect(closedStale)

    workspace.focus(paneId: rightPane.id)
    let closedSecond = workspace.close()
    #expect(closedSecond)
    #expect(workspace.allLeaves.count == 1)
    #expect(!workspace.isSplit)
    #expect(workspace.zoomedPane == nil)
}

@Test("CommandPaletteEngine exposes every pane command with keyboard shortcuts")
func paletteExposesPaneCommands() {
    let items = CommandPaletteEngine.buildItems(
        rows: [],
        selectedTaskId: nil,
        presence: PresenceSnapshot(me: "", tasks: [:], accounts: []),
        candidates: [],
        profiles: [],
        activeProfileName: nil,
        terminalControlling: false
    )
    let paneActions = items.filter { $0.group == PaletteGroup.pane }.map { $0.action }
    #expect(paneActions.contains(.splitPaneRight))
    #expect(paneActions.contains(.splitPaneDown))
    #expect(paneActions.contains(.zoomPane))
    #expect(paneActions.contains(.closePane))
    #expect(paneActions.contains(.focusNextPane))
    #expect(paneActions.contains(.focusPreviousPane))
    #expect(paneActions.contains(.movePaneNext))
    #expect(paneActions.contains(.movePanePrevious))
}

@MainActor
@Test("Each terminal pane keeps its own terminal and project in the one keyed store")
func paneTerminalSessionsStayBoundToTheirPane() throws {
    var workspace = PaneWorkspaceState(initialContent: .activeWork)
    let paneA = workspace.split(axis: .horizontal, newContent: .terminal(program: "shell", project: "project-a"))
    let paneB = workspace.split(axis: .vertical, newContent: .terminal(program: "shell", project: "project-b"))
    let store = TerminalSessionStore()
    let keyA = TerminalSessionStore.paneThreadKey(paneA.id)
    let keyB = TerminalSessionStore.paneThreadKey(paneB.id)
    #expect(keyA != keyB)
    #expect(TerminalSessionStore.isPaneKey(keyA))

    let sessionA = try store.attachDemo(terminalId: "demo-term-a", project: "project-a", program: "shell", branch: "project-a", makeActive: false)
    let sessionB = try store.attachDemo(terminalId: "demo-term-b", project: "project-b", program: "shell", branch: "project-b", makeActive: false)
    #expect(store.bind(terminalId: "demo-term-a", toThreadKey: keyA, project: "project-a"))
    #expect(store.bind(terminalId: "demo-term-b", toThreadKey: keyB, project: "project-b"))
    #expect(sessionA !== sessionB)
    #expect(store.activeTerminalId == nil)
    #expect(store.terminalId(forPane: paneA.id, project: "project-a") == "demo-term-a")
    #expect(store.terminalId(forPane: paneB.id, project: "project-b") == "demo-term-b")
    #expect(store.paneOwnedTerminalIds == ["demo-term-a", "demo-term-b"])

    #expect(!store.bind(terminalId: "demo-term-a", toThreadKey: keyB, project: "project-b"))
    #expect(!store.bind(terminalId: "demo-term-a", toThreadKey: TerminalSessionStore.taskThreadKey("t1")))
    #expect(!store.bind(terminalId: "demo-term-b", toThreadKey: TerminalSessionStore.chatThreadKey("c1")))
    #expect(store.terminalId(forPane: paneB.id, project: "project-b") == "demo-term-b")
    #expect(!store.hasReusableLiveTerminal(taskId: nil, runId: nil, project: "project-a", program: "shell", reuseExisting: true))

    #expect(store.terminalId(forPane: paneA.id, project: "project-b") == nil)

    let beforeDrop = workspace
    let stale = workspace.moveTerminal(paneA.id, beside: UUID(), axis: .vertical)
    #expect(!stale)
    let same = workspace.moveTerminal(paneA.id, beside: paneA.id, axis: .horizontal)
    #expect(!same)
    let primary = workspace.moveTerminal(workspace.allLeaves[0].id, beside: paneB.id, axis: .horizontal)
    #expect(!primary)
    #expect(workspace == beforeDrop)
    workspace.toggleZoom(paneId: paneB.id)
    let moved = workspace.moveTerminal(paneA.id, beside: paneB.id, axis: .horizontal)
    #expect(moved)
    #expect(workspace.zoomedPane == nil)
    #expect(workspace.focusedPane == paneA)
    #expect(workspace.allLeaves.map(\.id) == [beforeDrop.allLeaves[0].id, paneB.id, paneA.id])
    store.releasePaneTerminals(keeping: Set(workspace.allLeaves.map(\.id)))
    #expect(store.session(for: "demo-term-a") === sessionA)
    #expect(sessionA.isAttached && sessionB.isAttached)

    let closedB = workspace.close(paneId: paneB.id)
    #expect(closedB)
    store.releasePaneTerminals(keeping: [paneA.id])
    #expect(store.paneOwnedTerminalIds == ["demo-term-a"])
    #expect(store.terminalId(forPane: paneB.id, project: "project-b") == nil)
    #expect(!sessionB.isAttached)
    #expect(sessionA.isAttached)
    #expect(store.session(for: "demo-term-b") === sessionB)
}

@Test("Split panes hold chats, CLI sessions, a terminal and documents, in that order")
func splitPaneDefaultContent() {
    #expect(PaneWorkspaceState.splittable(.terminal(program: "shell", project: "toolroll")))
    #expect(!PaneWorkspaceState.splittable(.activeWork))
    #expect(PaneWorkspaceState.splittable(.artifact))
    #expect(PaneWorkspaceState.splittable(.agentChat(threadId: "c")))
    #expect(PaneWorkspaceState.splittable(.cliThread(threadId: "s")))

    let none = PaneWorkspaceState.defaultSplitContent(existing: [.activeWork], chatThreadIds: [], cliThreadIds: [])
    #expect(none == .artifact)
    let chat = PaneWorkspaceState.defaultSplitContent(existing: [.activeWork], chatThreadIds: ["c-1", "c-2"], cliThreadIds: ["s-1"])
    #expect(chat == .agentChat(threadId: "c-1"))
    let next = PaneWorkspaceState.defaultSplitContent(existing: [.activeWork, .agentChat(threadId: "c-1"), .agentChat(threadId: "c-2")], chatThreadIds: ["c-1", "c-2"], cliThreadIds: ["s-1"])
    #expect(next == .cliThread(threadId: "s-1"))
    let last = PaneWorkspaceState.defaultSplitContent(existing: [.activeWork, .cliThread(threadId: "s-1")], chatThreadIds: [], cliThreadIds: ["s-1"])
    #expect(last == .artifact)
    let terminal = PaneWorkspaceState.defaultSplitContent(existing: [.activeWork], chatThreadIds: [], cliThreadIds: [], terminalProject: .some("toolroll"))
    #expect(terminal == .terminal(program: "shell", project: "toolroll"))
    let secondTerminal = PaneWorkspaceState.defaultSplitContent(existing: [.activeWork, .terminal(program: "shell", project: "toolroll")], chatThreadIds: [], cliThreadIds: [], terminalProject: .some("toolroll"))
    #expect(secondTerminal == .artifact)
}

@Test("Cycling focus back to the primary pane marks it focused, so its composer takes the cursor")
func primaryPaneFocusFollowsCycling() {
    var workspace = PaneWorkspaceState(initialContent: .activeWork)
    #expect(workspace.isPrimaryWorkFocused)
    _ = workspace.split(axis: .horizontal, newContent: .agentChat(threadId: "c-1"))
    #expect(!workspace.isPrimaryWorkFocused)
    workspace.focusAdjacent(step: 1)
    #expect(workspace.isPrimaryWorkFocused)
    workspace.focusAdjacent(step: -1)
    #expect(!workspace.isPrimaryWorkFocused)
}
