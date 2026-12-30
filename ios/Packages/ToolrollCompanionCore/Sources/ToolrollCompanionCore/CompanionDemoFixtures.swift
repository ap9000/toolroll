import Foundation
import ToolrollShared

/// The built-in demo workspace (zero network; App Store Review Guideline 2.1). Every fixture is an Engine API
/// response body, decoded through the same models as live data.
public enum CompanionDemoFixtures {
    public static let workspaceLabel = SharedDemoFixtures.workspaceLabel

    public static let decideTask = SharedDemoFixtures.decideTask
    public static let reviewTask = SharedDemoFixtures.reviewTask
    public static let runningTask = SharedDemoFixtures.runningTask
    public static let doneTask = SharedDemoFixtures.doneTask
    public static let runningRun = SharedDemoFixtures.runningRun

    public enum FixtureError: Error {
        case missing(String)
    }

    public static func workRows() throws -> WorkRows {
        try SharedDemoFixtures.workRows()
    }

    #if DEBUG
    static func answerSteps(_ answers: [LeadAnswered]) -> StepCards {
        StepCards(leadAnswers: answers, task: .init(id: runningTask, root: runningTask, title: "Keep the message list still", state: "running"),
                  chain: .planFirst, headline: "Working")
    }
    #endif

    public static func steps(task: String) throws -> StepCards {
        if task == SharedDemoFixtures.questionTask {
            return StepCards(task: .init(id: task, root: task, title: SharedDemoFixtures.questionTitle, state: "running"),
                             chain: .planFirst, headline: "Needs you",
                             question: .init(id: 77, text: SharedDemoFixtures.question.sentence,
                                             recap: "Rounding each item can change the total by a cent.", agent: "Codex", options: [
                                                .init(id: "order", label: "Whole order", consequence: "Matches the receipt.", recommended: HomeSample.current != .noPick, reversible: true),
                                                .init(id: "item", label: "Each item", consequence: "Matches individual prices.", recommended: false, reversible: true),
                                             ]))
        }
        let allowed = Set([decideTask, reviewTask, runningTask, doneTask])
        guard allowed.contains(task) else {
            throw CompanionRPCError(code: CompanionRPCError.notFound, message: "No such task")
        }
        do {
            return try SharedDemoFixtures.decode("steps-\(task)", as: StepCards.self)
        } catch SharedDemoFixtures.FixtureError.missing(let message) {
            throw CompanionRPCError(code: CompanionRPCError.notFound, message: message)
        }
    }

    public static func diff(task: String) throws -> ResultDiff {
        do {
            return try SharedDemoFixtures.diff(task: task)
        } catch SharedDemoFixtures.FixtureError.missing(let message) {
            throw CompanionRPCError(code: CompanionRPCError.notFound, message: message)
        }
    }

    public static func diffFile(task: String, file: Int) throws -> ResultDiffFile {
        do {
            return try SharedDemoFixtures.diffFile(task: task, file: file)
        } catch SharedDemoFixtures.FixtureError.missing(let message) {
            throw CompanionRPCError(code: CompanionRPCError.notFound, message: message)
        }
    }

    public static func liveWindow(run: Int) throws -> LiveSessionWindow {
        do {
            return try SharedDemoFixtures.liveWindow(run: run)
        } catch SharedDemoFixtures.FixtureError.missing(let message) {
            throw CompanionRPCError(code: CompanionRPCError.notFound, message: message)
        }
    }

    /// What the simulated watch emits, in a loop, while the demo build "runs".
    public static var liveScript: [LiveRecord] { SharedDemoFixtures.liveScript }
}
