import Foundation
import Testing
@testable import ToolrollShared

private struct Walk: Decodable {
    struct Path: Decodable {
        let mac, phone: String
        let post, rpc: String?
        let gap: [String: String]?
    }
    let tasks, notices: [String: Path]
}

@Test func inboxDestinationsRetainTheirControls() throws {
    let root = (0..<5).reduce(URL(fileURLWithPath: #filePath)) { url, _ in url.deletingLastPathComponent() }
    func source(_ path: String) throws -> String {
        try String(contentsOf: root.appendingPathComponent(path + ".swift"), encoding: .utf8)
    }
    let table = try JSONDecoder().decode(Walk.self, from: Data(contentsOf: root.appendingPathComponent("test/need-walk.json")))
    let shared = try source("swift/ToolrollShared/Sources/ToolrollSharedUI/QuestionAnswers")
    for phone in [true, false] {
        let client = phone ? "phone" : "mac"
        let app = phone ? "ios/ToolrollCompanion/" : "mac/Sources/ToolrollApp/"
        let views = try source(app + (phone ? "ThreadViews" : "MainWorkbenchView"))
        let task = phone ? "TaskDetailView" : "TaskCockpitView"
        let flow = phone ? "FlowDecisionView" : "FlowDecisionSheet"
        let cockpit = try source(app + task)
        let inbox = try source(app + (phone ? "WorkInboxView" : "WorkHomeView"))
        let entry = phone ? try source(app + "ToolrollCompanionApp") : views
        #expect(views.contains(phone ? "TaskDetailView(appState: appState, taskId: id)" : "TaskCockpitView(store: store)"))
        #expect(entry.contains(flow + "("))
        if phone {
            #expect(cockpit.contains("question.option."))
        } else {
            #expect(cockpit.contains("QuestionAnswers("))
            #expect(cockpit.contains("ResultAcceptanceButton("))
        }
        let core = "ios/Packages/ToolrollCompanionCore/Sources/ToolrollCompanionCore/"
        let routes = try (phone ? ["CompanionDataSource", "CompanionWorkSource", "CompanionFlow", "DirectTurbo"].map { try source(core + $0) }.joined()
                                 : source("mac/Sources/ToolrollCore/ToolrollClient") + source("mac/Sources/ToolrollCore/FlowDecisions"))
        var cases = table.tasks
        for notice in ["harness", "permission"] { cases[notice] = try #require(table.notices[notice]) }
        for (reason, path) in cases {
            let control = phone ? path.phone : path.mac
            let context = "\(client) \(reason) \(control)"
            let screen: String
            switch reason {
            case "card": screen = try source(app + flow)
            case "harness": screen = inbox
            case "permission":
                let chat = try source(app + (phone ? "DirectChatView" : "AgentChatView"))
                #expect(chat.contains("TurboStepCard("))
                screen = try source(app + (phone ? "TurboModeView" : "TurboStepCard"))
            default:
                let id = reason == "earlier-version" ? "prior" : reason
                #expect(EngineLink("/t/" + id) == .task(id))
                if ["earlier-version", "history", "fix-request", "finding", "vanished", "fix-dependency",
                    "stop-unproven", "sign-in", "define-task", "choose-agent", "choose-project"].contains(reason) ||
                    (!phone && ["launch", "storage", "agent-question"].contains(reason)) {
                    #expect(cockpit.contains("TaskRecoveryButton("))
                    screen = try source("swift/ToolrollShared/Sources/ToolrollSharedUI/TaskRecoveryButton")
                } else if reason == "answer" || reason == "questions" { screen = phone ? cockpit : shared }
                else if !phone && reason == "review-result" { screen = try source(app + "CardDecisions") }
                else { screen = cockpit }
            }
            let present = screen.split(separator: "\n").contains { line in
                line.contains(".accessibilityIdentifier(") && line.contains("\"\(control)\"") && !line.trimmingCharacters(in: .whitespaces).hasPrefix("//")
            }
            let missing = path.gap?[client] != nil
            if !missing || !["task.unhold", "task.retry", "task.requestPlan", "question.submit"].contains(control) {
                #expect(present == !missing, "\(context)")
            }
            if !missing {
                if phone {
                    let method = try #require(path.rpc)
                    #expect(routes.contains("\"\(method)\""), "\(context)")
                } else if reason != "permission" {
                    let post = try #require(path.post?.split(separator: "/").last)
                    #expect(routes.contains("/\(post)\""), "\(context)")
                }
            }
        }
    }
}
