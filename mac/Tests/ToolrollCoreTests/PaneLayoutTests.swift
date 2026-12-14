import Foundation
import Testing
@testable import ToolrollCore

@Test("PaneWorkspaceState supports split right/down, zoom, focus cycle, move, and close")
func paneLayoutOperations() {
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

    let closedFirst = workspace.close()
    #expect(closedFirst)
    #expect(workspace.allLeaves.count == 2)
    #expect(workspace.allLeaves.contains(where: { $0.id == workspace.focusedPaneId }))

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
@Test("Each terminal pane keeps its own session and project, whatever is opened later")
func paneTerminalSessionsStayBoundToTheirPane() {
    var workspace = PaneWorkspaceState(initialContent: .activeWork)
    let paneA = workspace.split(axis: .horizontal, newContent: .terminal(program: "shell", project: "project-a"))
    let paneB = workspace.split(axis: .vertical, newContent: .terminal(program: "shell", project: "project-b"))
    let sessions = PaneTerminalSessions()

    #expect(PaneTerminalBinding(pane: workspace.allLeaves[0]) == nil)
    let bindingA = try! #require(PaneTerminalBinding(pane: paneA))
    let bindingB = try! #require(PaneTerminalBinding(pane: paneB))
    #expect(bindingA.project == "project-a")
    #expect(bindingB.project == "project-b")

    let sessionA = sessions.session(for: bindingA)
    let sessionB = sessions.session(for: bindingB)
    #expect(sessionA !== sessionB)
    #expect(sessions.session(for: bindingA) === sessionA)
    #expect(sessions.binding(for: paneA.id)?.project == "project-a")

    sessionA.attachDemo(taskId: "pane", program: "shell", branch: "project-a")
    sessionB.attachDemo(taskId: "pane", program: "shell", branch: "project-b")
    #expect(sessionA.branch == "project-a")
    #expect(sessions.session(for: bindingA).branch == "project-a")

    let closedB = workspace.close(paneId: paneB.id)
    #expect(closedB)
    sessions.retain(paneIds: Set(workspace.allLeaves.map(\.id)))
    #expect(sessions.paneIds == [paneA.id])
    #expect(sessionB.connectionState == .idle)
    #expect(sessionA.connectionState == .connected)

    let rebound = PaneTerminalBinding(paneId: paneA.id, program: "shell", project: "project-c")
    #expect(sessions.session(for: rebound) !== sessionA)
    #expect(sessionA.connectionState == .idle)
}

@Test("Split panes hold chats, documents and CLI sessions, never a terminal")
func splitPanesNeverOpenTerminals() {
    #expect(!PaneWorkspaceState.splittable(.terminal(program: "shell", project: "toolroll")))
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
