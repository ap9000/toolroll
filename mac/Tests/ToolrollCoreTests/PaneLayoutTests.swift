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

    let rightPane = workspace.split(axis: .horizontal, newContent: .terminal(program: "shell", project: "toolroll"))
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
