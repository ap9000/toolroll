#if DEBUG
import AppKit
import SwiftUI
import Testing
import enum ToolrollShared.EngineLink
import struct ToolrollShared.TurboRequest
@testable import ToolrollCore
@testable import ToolrollApp

private final class OfflineWalk: URLProtocol, @unchecked Sendable {
    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
    override func startLoading() { client?.urlProtocol(self, didFailWithError: URLError(.notConnectedToInternet)) }
    override func stopLoading() {}
}

private struct WalkRead: Decodable {
    let id, control: String
    let missing: Bool
    let row: WorkRow?
    let href: String?
    let steps: StepCardsResponse?
    let overview: TaskOverviewResponse?
    let result: TaskResultResponse?
    let diff: ResultDiffResponse?
    let card: ApprovalCard?
    let detail: FlowDecisionView?
    let inbox: WorkRowsResponse?
    let request: TurboRequest?
}

@MainActor
func renderNeeds(in folder: URL) async throws {
    let data = try Data(contentsOf: folder.appendingPathComponent("mac.json"))
    let cases = try JSONDecoder().decode([String: WalkRead].self, from: data)
    let config = URLSessionConfiguration.ephemeral
    config.protocolClasses = [OfflineWalk.self]
    let session = URLSession(configuration: config)
    defer { session.invalidateAndCancel() }
    #expect(!cases.isEmpty)
    for size in [DynamicTypeSize.large, .accessibility5] {
        for reason in cases.keys.sorted() {
            let fixture = try #require(cases[reason])
            let name = "mac-\(reason)-\(size)"
            let store = WorkbenchStore(demoMode: true)
            store.isSetupOpen = false
            store.client = ToolrollClient(profile: store.activeProfile, session: session)
            store.isLocalSession = true
            let page: AnyView
            if let step = fixture.request {
                page = AnyView(TurboStepCard(store: store, threadID: fixture.id, step: step, count: 1))
            } else if let inbox = fixture.inbox {
                store.workRowsResponse = inbox
                page = AnyView(WorkHomeView(store: store))
            } else if let detail = fixture.detail {
                let ref = try #require(flowCardRef(href: fixture.href))
                #expect(detail.flow.id == ref.flow)
                let card = try #require(detail.cards.first { $0.id == ref.card })
                page = AnyView(FlowDecisionSheet(store: store, session: FlowDecisionSession(flow: detail.flow, card: card)))
            } else {
                let row = try #require(fixture.row)
                store.workRowsResponse = store.workRowsResponse.withRows([row])
                guard case .task(let task) = EngineLink(row.href) else {
                    Issue.record("Could not open \(name)")
                    continue
                }
                store.selectedTaskId = task
                store.stepCards = fixture.steps
                store.taskOverview = fixture.overview
                store.loadWalkRead(card: fixture.card, result: fixture.result, diff: fixture.diff)
                #expect(store.selectedRow?.id == fixture.id)
                page = AnyView(TaskCockpitView(store: store))
            }
            let screen = Screen(page.environment(\.dynamicTypeSize, size).preferredColorScheme(.light))
            defer { screen.close() }
            screen.window.appearance = NSAppearance(named: .aqua)
            let view = try #require(screen.window.contentView)
            view.layoutSubtreeIfNeeded()
            await Task.yield()
            let menu = reason == "define-task"
            let button = screen.control(menu ? "task.more" : fixture.control)
            #expect((button == nil) == fixture.missing, "\(name)")
            if let button {
                if let node = button as? NSObject, node.responds(to: Selector(("accessibilityPerformScrollToVisible"))) {
                    _ = node.perform(Selector(("accessibilityPerformScrollToVisible")))
                }
                view.layoutSubtreeIfNeeded()
                #expect(button.isAccessibilityEnabled?() == true, "\(name)")
                let frame = button.accessibilityFrame?() ?? .zero
                #expect(screen.window.frame.intersects(frame), "\(name)")
                if menu {
                    let observer = MenuCheck(control: fixture.control)
                    observer.check(button)
                    #expect(observer.found, "\(name)")
                }
            }
            let image = try windowBitmap(view, sessions: [])
            let png = try #require(image.representation(using: .png, properties: [:]))
            try png.write(to: folder.appendingPathComponent(name + ".png"))
        }
    }
}

@MainActor
private final class MenuCheck: NSObject {
    let control: String
    var found = false
    init(control: String) { self.control = control }

    func check(_ button: AnyObject) {
        NotificationCenter.default.addObserver(self, selector: #selector(opened), name: NSMenu.didBeginTrackingNotification, object: nil)
        defer { NotificationCenter.default.removeObserver(self) }
        _ = button.accessibilityPerformPress?()
    }

    @objc func opened(_ notice: Notification) {
        guard let menu = notice.object as? NSMenu else { return }
        found = menu.items.contains { item in
            let identifier = (item as AnyObject).accessibilityIdentifier?()
            return identifier == control && item.isEnabled && !item.isHidden
        }
        menu.cancelTracking()
    }
}
#endif
