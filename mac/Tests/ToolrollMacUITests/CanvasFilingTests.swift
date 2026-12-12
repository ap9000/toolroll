import Foundation
import Testing
@testable import ToolrollApp
import ToolrollCore

@Test("A disconnected Mac keeps an immediate pin as the same draft through retries")
@MainActor
func canvasFilingRetry() async throws {
    let profiles = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    let store = WorkbenchStore(profileStore: ProfileStore(fileURL: profiles))
    await store.createCanvasPin(session: store.canvasSession, route: "/work", path: "/work", xFrac: 0.3, yFrac: 0.7,
                                kind: .change, body: "Move the status below the title.", fileImmediately: true)
    let original = try #require(store.canvasPins.first)
    #expect(store.draftCanvasPins == [original])
    let identity = CanvasPinTaskText.filingKey(project: nil, batch: [original])
    await store.submitDraftPins(grouping: .perPin)
    #expect(CanvasPinTaskText.filingKey(project: nil, batch: store.draftCanvasPins) == identity)
    #expect(store.draftCanvasPins == [original])
    #expect(store.canvasPins.count == 1)
    #expect(store.canvasPins.first?.linkedTaskId == nil)
}

@MainActor
private func canvasStore(_ root: URL) throws -> WorkbenchStore {
    let store = WorkbenchStore(profileStore: ProfileStore(fileURL: root.appendingPathComponent("profiles.json")))
    store.projectsRead = .init(canAdd: false, projects: try ["Alpha", "Beta"].map { name in
        let directory = root.appendingPathComponent(name)
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        return .init(name: name, path: directory.path)
    })
    store.selectedProject = "Alpha"
    return store
}

@Test("Switching projects retires previous drafts even when the next project reuses a pin ID")
@MainActor
func canvasProjectSwitch() async throws {
    let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    defer { try? FileManager.default.removeItem(at: root) }
    let store = try canvasStore(root)
    await store.loadCanvasForCurrentProject()
    await store.createCanvasPin(session: store.canvasSession, route: "/", path: "/", xFrac: 0.3, yFrac: 0.7, kind: .options,
                                body: "Try a narrower sidebar.", fileImmediately: false)
    let previous = try #require(store.draftCanvasPins.first)
    let other = try #require(YouiCanvasStorage.loadPins(projectRoot: root.appendingPathComponent("Alpha").path).first)
    _ = try #require(YouiCanvasStorage.writeYouiRequest(projectRoot: root.appendingPathComponent("Beta").path,
                                                    projectName: "Beta", pin: other))
    store.selectedProject = "Beta"
    #expect(store.draftCanvasPins.isEmpty)
    await store.loadCanvasForCurrentProject()
    await store.createCanvasPin(session: try #require(previous.canvasSession), route: "/", path: "/", xFrac: 0.4,
                                yFrac: 0.3, kind: .change, body: "Late snapshot", fileImmediately: false)
    #expect(store.canvasPins.count == 1)
    await store.submitPins([previous], grouping: .perPin)
    let saved = try #require(YouiCanvasStorage.loadPins(projectRoot: root.appendingPathComponent("Beta").path).first)
    #expect(saved.isDraft)
    let file = root.appendingPathComponent("Beta/.youi/requests/\(previous.id).json")
    let record = try #require(JSONSerialization.jsonObject(with: Data(contentsOf: file)) as? [String: Any])
    #expect(record["task"] == nil)
}

@Test("Task details never take a cached pin or board from another project")
@MainActor
func canvasTaskProject() async throws {
    let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    defer { try? FileManager.default.removeItem(at: root) }
    let store = try canvasStore(root)
    let pin = CanvasPin(artboardRoute: "/", artboardPath: "/", xFrac: 0.4, yFrac: 0.3, kind: .change,
                        body: "Private feedback", author: nil, isDraft: false, linkedTaskId: "task-b", viewport: "desktop")
    _ = try #require(YouiCanvasStorage.writeYouiRequest(projectRoot: root.appendingPathComponent("Alpha").path,
                                                    projectName: "Alpha", pin: pin))
    await store.loadCanvasForCurrentProject()
    let cached = try #require(store.canvasPins.first)
    #expect(store.linkedCanvasPins(forTaskId: "task-b", projectName: "Alpha") == [cached])
    #expect(store.linkedCanvasPins(forTaskId: "task-b", projectName: "Beta").isEmpty)
    #expect(store.linkedCanvasPins(forTaskId: "task-b", projectName: nil).isEmpty)
    #expect(store.linkedCanvasArtboard(for: cached, projectName: "Beta") == nil)
}

@Test("Submitting options keeps a private draft until the intake writes its task receipt")
@MainActor
func canvasOptionsReceipt() async throws {
    let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    defer { try? FileManager.default.removeItem(at: root) }
    let store = try canvasStore(root)
    await store.loadCanvasForCurrentProject()
    await store.createCanvasPin(session: store.canvasSession, route: "/", path: "/", xFrac: 0.3, yFrac: 0.7, kind: .options,
                                body: "Compare compact headers.", fileImmediately: true)
    let pin = try #require(store.canvasPins.first)
    #expect(pin.isDraft && pin.linkedTaskId == nil)
    let project = root.appendingPathComponent("Alpha")
    #expect(YouiCanvasStorage.loadPins(projectRoot: project.path).first?.isDraft == true)
    let file = project.appendingPathComponent(".youi/requests/\(pin.id).json")
    var old = try #require(JSONSerialization.jsonObject(with: Data(contentsOf: file)) as? [String: Any])
    old["canvas"] = ["isDraft": false, "state": "mobile"]
    try JSONSerialization.data(withJSONObject: old).write(to: file)
    let legacy = try #require(YouiCanvasStorage.loadPins(projectRoot: project.path).first)
    #expect(legacy.awaitingOptions)
    #expect(legacy.viewport == "mobile" && !legacy.layoutUnknown)
    _ = try #require(YouiCanvasStorage.writeYouiRequest(projectRoot: project.path, projectName: "Alpha", pin: pin))
    let receipt = project.appendingPathComponent(".youi/requests/\(pin.id).task.json")
    try Data(#"{"schema":"youi.request-task/v1","request":"\#(pin.id)","runner":"Toolroll","task":{"id":"chosen"}}"#.utf8).write(to: receipt)
    await store.loadCanvasForCurrentProject()
    let accepted = try #require(store.canvasPins.first)
    #expect(!accepted.isDraft && accepted.linkedTaskId == "chosen")
}
