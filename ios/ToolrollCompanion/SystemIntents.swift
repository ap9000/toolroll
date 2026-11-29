import AppIntents
import Foundation
import ToolrollCompanionCore
import UIKit

// Siri and Shortcuts. Read-only: the answers come from the glance the app last wrote to the App Group (no connection
// to the Mac), and the actions only open the app. "Ask the lead" puts a draft in the Lead tab that still needs a tap on
// Send; nothing here approves, accepts, lands, ships or sends.

struct WhatNeedsMeIntent: AppIntent {
    static let title: LocalizedStringResource = "What needs me?"
    static let description = IntentDescription(
        "Says what waits on you in Toolroll, as of the app's last update. Read-only: nothing is approved from here.",
        categoryName: "Work"
    )

    @MainActor
    func perform() async throws -> some IntentResult & ReturnsValue<Int> & ProvidesDialog {
        let glance = SpokenGlance.current()
        let answer = CompanionGlanceWords.needsAnswer(glance, now: Date())
        return .result(value: glance?.needsCount ?? 0, dialog: "\(answer)")
    }
}

struct WhatsRunningIntent: AppIntent {
    static let title: LocalizedStringResource = "What's running?"
    static let description = IntentDescription(
        "Says which Toolroll tasks are running, as of the app's last update. Read-only.",
        categoryName: "Work"
    )

    @MainActor
    func perform() async throws -> some IntentResult & ReturnsValue<Int> & ProvidesDialog {
        let glance = SpokenGlance.current()
        let answer = CompanionGlanceWords.runningAnswer(glance, now: Date())
        return .result(value: glance?.runningCount ?? 0, dialog: "\(answer)")
    }
}

struct AskLeadIntent: AppIntent {
    static let title: LocalizedStringResource = "Ask the lead"
    static let description = IntentDescription(
        "Opens the Lead tab with your message as a draft. Nothing is sent until you tap Send.",
        categoryName: "Lead"
    )
    static let openAppWhenRun = true

    @Parameter(
        title: "Message",
        inputOptions: String.IntentInputOptions(capitalizationType: .sentences, multiline: true, autocorrect: true),
        requestValueDialog: "What do you want to ask the lead?"
    )
    var message: String

    static var parameterSummary: some ParameterSummary {
        Summary("Ask the lead \(\.$message)")
    }

    @MainActor
    func perform() async throws -> some IntentResult & ProvidesDialog {
        switch CompanionLeadDraft.validate(message) {
        case .failure(let problem):
            return .result(dialog: "\(problem.message)")
        case .success(let text):
            // Added when the Lead tab is on screen (after the unlock, if that's on). If it won't fit with an unsent
            // draft, the app asks what to do; so this only promises what has happened.
            let router = SystemRouter.shared
            guard router.acceptsDraft, router.route(.lead(draft: text)) else {
                return .result(dialog: "Couldn't add your message: too many messages are already waiting. Open Toolroll to review them.")
            }
            return .result(dialog: "Opening the Lead tab with your message as a draft. Nothing is sent until you tap Send.")
        }
    }
}

struct OpenTaskIntent: OpenIntent {
    static let title: LocalizedStringResource = "Open task"
    static let description = IntentDescription("Opens a Toolroll task in the app.", categoryName: "Work")

    @Parameter(title: "Task")
    var target: ToolrollTaskEntity

    @MainActor
    func perform() async throws -> some IntentResult {
        if let id = CompanionTaskId.valid(target.id) { SystemRouter.shared.route(.task(id)) }
        return .result()
    }
}

/// A task the app last saw (what needs you, what runs, the last result), for "Open task".
struct ToolrollTaskEntity: AppEntity {
    static let typeDisplayRepresentation: TypeDisplayRepresentation = "Toolroll task"
    static let defaultQuery = ToolrollTaskQuery()

    let id: String
    let name: String
    let status: String

    var displayRepresentation: DisplayRepresentation {
        DisplayRepresentation(title: "\(name)", subtitle: "\(status)")
    }

    init(item: CompanionGlance.Item) {
        id = item.taskId ?? item.id
        name = CompanionGlanceWords.entityName(item)
        status = item.status
    }

    init(id: String) {
        self.id = id
        name = "Task \(id.suffix(6))"
        status = "Open in Toolroll"
    }
}

/// Reads the App Group glance only. A saved shortcut whose task is no longer listed still opens it by id.
struct ToolrollTaskQuery: EntityStringQuery {
    @MainActor
    private func listed() -> [ToolrollTaskEntity] {
        (SpokenGlance.current()?.openableTasks ?? []).map(ToolrollTaskEntity.init(item:))
    }

    func entities(for identifiers: [String]) async throws -> [ToolrollTaskEntity] {
        let known = Dictionary(await listed().map { ($0.id, $0) }, uniquingKeysWith: { first, _ in first })
        return identifiers.compactMap { id in known[id] ?? CompanionTaskId.valid(id).map(ToolrollTaskEntity.init(id:)) }
    }

    func entities(matching string: String) async throws -> [ToolrollTaskEntity] {
        let query = string.trimmingCharacters(in: .whitespaces)
        guard !query.isEmpty else { return await listed() }
        return await listed().filter { $0.name.localizedCaseInsensitiveContains(query) || $0.status.localizedCaseInsensitiveContains(query) }
    }

    func suggestedEntities() async throws -> [ToolrollTaskEntity] {
        await listed()
    }
}

/// The glance as Siri may say it: counts only while the iPhone is locked (its titles setting aside), since a spoken
/// answer or the Shortcuts picker isn't covered by the Lock Screen's redaction.
enum SpokenGlance {
    @MainActor
    static func current() -> CompanionGlance? {
        ToolrollAppGroup.loadGlance()?.visible(locked: !UIApplication.shared.isProtectedDataAvailable)
    }
}

/// Siri phrases and the Shortcuts app's Toolroll actions.
struct ToolrollShortcuts: AppShortcutsProvider {
    static var appShortcuts: [AppShortcut] {
        AppShortcut(
            intent: WhatNeedsMeIntent(),
            phrases: [
                "What needs me in \(.applicationName)",
                "What's waiting in \(.applicationName)",
                "Check \(.applicationName)",
            ],
            shortTitle: "What needs me?",
            systemImageName: "tray.full"
        )
        AppShortcut(
            intent: WhatsRunningIntent(),
            phrases: [
                "What's running in \(.applicationName)",
                "What is \(.applicationName) working on",
            ],
            shortTitle: "What's running?",
            systemImageName: "circle.dashed"
        )
        AppShortcut(
            intent: AskLeadIntent(),
            phrases: [
                "Ask the lead in \(.applicationName)",
                "Ask my \(.applicationName) lead",
            ],
            shortTitle: "Ask the lead",
            systemImageName: "bubble.left.and.bubble.right"
        )
        AppShortcut(
            intent: OpenTaskIntent(),
            phrases: [
                "Open \(\.$target) in \(.applicationName)",
                "Open a task in \(.applicationName)",
            ],
            shortTitle: "Open task",
            systemImageName: "arrow.up.forward.app"
        )
        AppShortcut(
            intent: OpenToolrollIntent(),
            phrases: [
                "Open \(.applicationName) needs you",
                "Show what needs me in \(.applicationName)",
            ],
            shortTitle: "Open Toolroll",
            systemImageName: "rectangle.portrait.and.arrow.forward"
        )
    }
}
