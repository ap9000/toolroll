import Foundation

/// What a skill step can show (matches `SKILL_UI_PRIMITIVES` in TS).
public enum SkillUIPrimitive: Hashable, Codable, Sendable {
    case questionCard
    case liveSpec
    case abPicker
    case unknown(String)

    public var rawValue: String {
        switch self {
        case .questionCard: return "question-card"
        case .liveSpec: return "live-spec"
        case .abPicker: return "ab-picker"
        case .unknown(let value): return value
        }
    }

    public init(rawValue: String) {
        switch rawValue {
        case "question-card": self = .questionCard
        case "live-spec": self = .liveSpec
        case "ab-picker": self = .abPicker
        default: self = .unknown(rawValue)
        }
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.singleValueContainer()
        self.init(rawValue: try container.decode(String.self))
    }

    public func encode(to encoder: Encoder) throws {
        var container = encoder.singleValueContainer()
        try container.encode(rawValue)
    }

    public static let allStandard: [SkillUIPrimitive] = [.questionCard, .liveSpec, .abPicker]
}

// MARK: - Primitive Payloads

public struct SkillQuestionChoice: Identifiable, Hashable, Codable, Sendable {
    public let id: String
    public let label: String
    public let summary: String?
    public let recommended: Bool?
    public let consequence: String?

    public init(id: String, label: String, summary: String? = nil, recommended: Bool? = nil, consequence: String? = nil) {
        self.id = id
        self.label = label
        self.summary = summary
        self.recommended = recommended
        self.consequence = consequence
    }
}

public struct SkillQuestionAnswer: Hashable, Codable, Sendable {
    public let choiceId: String?
    public let customText: String?
    public let decidedForMe: Bool
    public let answeredBy: String
    public let answeredAt: String

    public init(choiceId: String?, customText: String?, decidedForMe: Bool, answeredBy: String, answeredAt: String) {
        self.choiceId = choiceId
        self.customText = customText
        self.decidedForMe = decidedForMe
        self.answeredBy = answeredBy
        self.answeredAt = answeredAt
    }
}

public struct SkillQuestion: Identifiable, Hashable, Codable, Sendable {
    public let id: String
    public let prompt: String
    public let context: String?
    public let sectionId: String?
    public let choices: [SkillQuestionChoice]
    public let allowCustomReply: Bool
    public let decideForMeLabel: String
    public var answer: SkillQuestionAnswer?

    public init(
        id: String,
        prompt: String,
        context: String? = nil,
        sectionId: String? = nil,
        choices: [SkillQuestionChoice],
        allowCustomReply: Bool = true,
        decideForMeLabel: String = "Decide for me",
        answer: SkillQuestionAnswer? = nil
    ) {
        self.id = id
        self.prompt = prompt
        self.context = context
        self.sectionId = sectionId
        self.choices = choices
        self.allowCustomReply = allowCustomReply
        self.decideForMeLabel = decideForMeLabel
        self.answer = answer
    }
}

public struct SkillQuestionCardPayload: Hashable, Codable, Sendable {
    public var currentIndex: Int
    public var questions: [SkillQuestion]

    public init(currentIndex: Int, questions: [SkillQuestion]) {
        self.currentIndex = currentIndex
        self.questions = questions
    }

    public var answeredCount: Int { questions.filter { $0.answer != nil }.count }
    public var allAnswered: Bool { !questions.isEmpty && answeredCount == questions.count }
    public var activeQuestion: SkillQuestion? {
        guard !questions.isEmpty else { return nil }
        let idx = min(max(0, currentIndex), questions.count - 1)
        return questions[idx]
    }
}

public struct SkillLiveSpecSection: Identifiable, Hashable, Codable, Sendable {
    public enum Status: String, Codable, Sendable {
        case pending, draft, locked
    }
    public let id: String
    public let heading: String
    public var body: String
    public var status: Status

    public init(id: String, heading: String, body: String, status: Status) {
        self.id = id
        self.heading = heading
        self.body = body
        self.status = status
    }
}

public struct SkillLiveSpecPayload: Hashable, Codable, Sendable {
    public let title: String
    public let subtitle: String?
    public var sections: [SkillLiveSpecSection]
    public var markdown: String
    public var locked: Bool
    public var lockedAt: String?
    public var digest: String?
    public let approveLabel: String
    public let nextStepTitle: String?

    public init(
        title: String,
        subtitle: String? = nil,
        sections: [SkillLiveSpecSection],
        markdown: String,
        locked: Bool,
        lockedAt: String? = nil,
        digest: String? = nil,
        approveLabel: String = "Approve & Continue",
        nextStepTitle: String? = nil
    ) {
        self.title = title
        self.subtitle = subtitle
        self.sections = sections
        self.markdown = markdown
        self.locked = locked
        self.lockedAt = lockedAt
        self.digest = digest
        self.approveLabel = approveLabel
        self.nextStepTitle = nextStepTitle
    }

    public var filledSectionCount: Int {
        sections.filter { $0.status != .pending }.count
    }
}

public struct SkillABOption: Identifiable, Hashable, Codable, Sendable {
    public let id: String
    public let badge: String
    public let title: String
    public let summary: String
    public let pros: [String]
    public let cons: [String]
    public let recommended: Bool?

    public init(
        id: String,
        badge: String,
        title: String,
        summary: String,
        pros: [String],
        cons: [String],
        recommended: Bool? = nil
    ) {
        self.id = id
        self.badge = badge
        self.title = title
        self.summary = summary
        self.pros = pros
        self.cons = cons
        self.recommended = recommended
    }
}

public struct SkillABPickerPayload: Hashable, Codable, Sendable {
    public let title: String
    public let prompt: String
    public let options: [SkillABOption]
    public var selectedOptionId: String?
    public var locked: Bool

    public init(
        title: String,
        prompt: String,
        options: [SkillABOption],
        selectedOptionId: String? = nil,
        locked: Bool = false
    ) {
        self.title = title
        self.prompt = prompt
        self.options = options
        self.selectedOptionId = selectedOptionId
        self.locked = locked
    }
}

// MARK: - Skill Step Session

public struct SkillStepSession: Identifiable, Hashable, Codable, Sendable {
    public enum Status: String, Codable, Sendable {
        case waiting
        case ready
        case handedOff = "handed-off"
    }

    public var id: String { "\(flowId):\(cardId):\(stageId):\(entry)" }
    public let version: Int
    public let flowId: Int
    public let cardId: Int
    public let stageId: String
    public let entry: Int
    public var revision: Int
    public let stepTitle: String
    public let stepIndex: Int
    public let stepCount: Int
    public let skillName: String
    public let skillVersion: String
    public var status: Status
    public let primitives: [SkillUIPrimitive]
    public let nextStepTitle: String?
    public var questionCard: SkillQuestionCardPayload?
    public var liveSpec: SkillLiveSpecPayload?
    public var abPicker: SkillABPickerPayload?
    public var updatedAt: String

    public init(
        version: Int = 1,
        flowId: Int,
        cardId: Int,
        stageId: String,
        entry: Int,
        revision: Int,
        stepTitle: String,
        stepIndex: Int,
        stepCount: Int,
        skillName: String,
        skillVersion: String,
        status: Status,
        primitives: [SkillUIPrimitive],
        nextStepTitle: String? = nil,
        questionCard: SkillQuestionCardPayload? = nil,
        liveSpec: SkillLiveSpecPayload? = nil,
        abPicker: SkillABPickerPayload? = nil,
        updatedAt: String
    ) {
        self.version = version
        self.flowId = flowId
        self.cardId = cardId
        self.stageId = stageId
        self.entry = entry
        self.revision = revision
        self.stepTitle = stepTitle
        self.stepIndex = stepIndex
        self.stepCount = stepCount
        self.skillName = skillName
        self.skillVersion = skillVersion
        self.status = status
        self.primitives = primitives
        self.nextStepTitle = nextStepTitle
        self.questionCard = questionCard
        self.liveSpec = liveSpec
        self.abPicker = abPicker
        self.updatedAt = updatedAt
    }

    /// The server takes the brief only once every question is answered.
    public var canApproveBrief: Bool {
        status != .handedOff && liveSpec?.locked == false && questionCard?.allAnswered == true
    }
}

public enum SkillStepAction: Sendable, Equatable, Encodable {
    case answerQuestion(expectedRevision: Int, questionId: String, choiceId: String?, customText: String?, decideForMe: Bool)
    case approveSpec(expectedRevision: Int)
    case selectOption(expectedRevision: Int, optionId: String, lockAndContinue: Bool)

    private enum CodingKeys: String, CodingKey {
        case action, expectedRevision, questionId, choiceId, customText, decideForMe
        case optionId, lockAndContinue
    }

    public func encode(to encoder: Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        switch self {
        case let .answerQuestion(rev, qid, choiceId, customText, decideForMe):
            try c.encode("answer-question", forKey: .action)
            try c.encode(rev, forKey: .expectedRevision)
            try c.encode(qid, forKey: .questionId)
            try c.encodeIfPresent(choiceId, forKey: .choiceId)
            try c.encodeIfPresent(customText, forKey: .customText)
            if decideForMe { try c.encode(true, forKey: .decideForMe) }
        case let .approveSpec(rev):
            try c.encode("approve-spec", forKey: .action)
            try c.encode(rev, forKey: .expectedRevision)
        case let .selectOption(rev, optionId, lock):
            try c.encode("select-option", forKey: .action)
            try c.encode(rev, forKey: .expectedRevision)
            try c.encode(optionId, forKey: .optionId)
            try c.encode(lock, forKey: .lockAndContinue)
        }
    }
}

// MARK: - Workflow Presets

public struct WorkflowPresetStep: Identifiable, Hashable, Codable, Sendable {
    public let id: String
    public let title: String
    public let kind: String
    public let symbol: String
    public let skillName: String?
    public let primitives: [SkillUIPrimitive]?
    public let summary: String

    public init(id: String, title: String, kind: String, symbol: String, skillName: String? = nil, primitives: [SkillUIPrimitive]? = nil, summary: String) {
        self.id = id
        self.title = title
        self.kind = kind
        self.symbol = symbol
        self.skillName = skillName
        self.primitives = primitives
        self.summary = summary
    }
}

public struct WorkflowPresetSummary: Identifiable, Hashable, Codable, Sendable {
    public let id: String
    public let templateId: String
    public let name: String
    public let tagline: String
    public let about: String
    public let symbol: String
    public let steps: [WorkflowPresetStep]
    /// The saved workflow this preset uses in the project it was read for, once there is one.
    public let workflow: String?

    public init(id: String, templateId: String, name: String, tagline: String, about: String, symbol: String, steps: [WorkflowPresetStep], workflow: String? = nil) {
        self.id = id
        self.templateId = templateId
        self.name = name
        self.tagline = tagline
        self.about = about
        self.symbol = symbol
        self.steps = steps
        self.workflow = workflow
    }

    private static let review = WorkflowPresetStep(id: "review", title: "Review", kind: "approval", symbol: "checkmark.seal", summary: "Read the result, then approve it or send it back")

    /// For the demo and previews. A connected app shows only the presets its server sent.
    public static let builtInPresets: [WorkflowPresetSummary] = [
        WorkflowPresetSummary(
            id: "new-feature",
            templateId: "t-new-feature",
            name: "New Feature",
            tagline: "Research it, answer a few questions, choose an option, build it, and review the result.",
            about: "Claude researches the request, asks what it needs to know and offers options. An agent builds what you chose, and you review the result.",
            symbol: "sparkles",
            steps: [
                WorkflowPresetStep(id: "research", title: "Research", kind: "report", symbol: "magnifyingglass", summary: "Investigate codebase and constraints"),
                WorkflowPresetStep(id: "grill-me", title: "Grill Me", kind: "skill", symbol: "bubble.left.and.text.bubble.right", skillName: "grill-me", primitives: [.questionCard, .liveSpec], summary: "Answer questions and approve the brief"),
                WorkflowPresetStep(id: "mock-abc", title: "Mock A / B / C", kind: "skill", symbol: "square.grid.3x1.below.line.grid.1x2", skillName: "mock-abc", primitives: [.abPicker, .liveSpec], summary: "Choose one of three options"),
                WorkflowPresetStep(id: "build", title: "Build", kind: "task", symbol: "hammer", summary: "Build what you chose"),
                review,
            ]
        ),
        WorkflowPresetSummary(
            id: "bug-fix",
            templateId: "t-bug-fix",
            name: "Bug Fix",
            tagline: "Find the cause, fix it, and review the result.",
            about: "An agent finds the cause, fixes it with a test, and you review the result.",
            symbol: "ladybug",
            steps: [
                WorkflowPresetStep(id: "reproduce", title: "Reproduce & Diagnose", kind: "report", symbol: "magnifyingglass", summary: "Isolate root cause and regression test"),
                WorkflowPresetStep(id: "fix", title: "Fix", kind: "task", symbol: "hammer", summary: "Apply minimal fix and regression test"),
                review,
            ]
        ),
        WorkflowPresetSummary(
            id: "refactor",
            templateId: "t-refactor",
            name: "Refactor",
            tagline: "Agree what must not change, refactor, and review the result.",
            about: "Claude asks what must stay the same, an agent refactors, and you review the result.",
            symbol: "arrow.triangle.2.circlepath",
            steps: [
                WorkflowPresetStep(id: "grill-me", title: "Scope & Risks", kind: "skill", symbol: "bubble.left.and.text.bubble.right", skillName: "grill-me", primitives: [.questionCard, .liveSpec], summary: "Agree what must not change"),
                WorkflowPresetStep(id: "refactor", title: "Refactor", kind: "task", symbol: "hammer", summary: "Restructure code cleanly"),
                review,
            ]
        ),
    ]
}

public struct SkillStepReadResponse: Codable, Equatable, Sendable {
    public let session: SkillStepSession?
    public init(session: SkillStepSession?) { self.session = session }
}

public struct SkillStepActionResponse: Codable, Equatable, Sendable {
    public let session: SkillStepSession
    public let movedTo: String?
    public init(session: SkillStepSession, movedTo: String? = nil) {
        self.session = session
        self.movedTo = movedTo
    }
}

public struct WorkflowPresetsResponse: Codable, Equatable, Sendable {
    public let presets: [WorkflowPresetSummary]
    public let newTask: NewTaskOptions?
    public let feature: String?
    public init(presets: [WorkflowPresetSummary], newTask: NewTaskOptions? = nil) {
        self.presets = presets
        self.newTask = newTask
        feature = newTask == nil ? nil : NewTaskOptions.feature
    }
}

// MARK: - Demo

/// The demo's skill steps: two example steps for one example task, answered on the device.
public actor DemoSkillSteps {
    public static let shared = DemoSkillSteps()
    public private(set) var session = SkillStepSession.grillMeExample()

    public init() {}

    public func act(_ action: SkillStepAction) -> SkillStepActionResponse {
        let done = session.answeringDemo(action)
        guard done.status == .handedOff else {
            session = done
            return SkillStepActionResponse(session: done)
        }
        let asked = done.skillName == "grill-me"
        session = asked ? .mockABCExample() : .grillMeExample()
        return SkillStepActionResponse(session: done, movedTo: asked ? "mock-abc" : "build")
    }
}

public extension SkillStepSession {
    static func grillMeExample() -> SkillStepSession {
        SkillStepSession(
            flowId: 12, cardId: 48, stageId: "grill-me", entry: 2, revision: 2,
            stepTitle: "Grill Me", stepIndex: 2, stepCount: 5, skillName: "grill-me", skillVersion: "builtin:0000000000000000",
            status: .waiting, primitives: [.questionCard, .liveSpec], nextStepTitle: "Mock A / B / C",
            questionCard: SkillQuestionCardPayload(currentIndex: 1, questions: [
                SkillQuestion(
                    id: "q1", prompt: "What should work offline first?",
                    context: "Threads are already cached on the phone. Replies aren't.", sectionId: "s1",
                    choices: [
                        SkillQuestionChoice(id: "c1", label: "Reading and replying", summary: "Replies wait and send in order once you're back.", recommended: true),
                        SkillQuestionChoice(id: "c2", label: "Everything, workflows included", summary: "Also edit steps offline.", consequence: "Needs a way to settle two edits of one step."),
                    ],
                    answer: SkillQuestionAnswer(choiceId: "c1", customText: nil, decidedForMe: false, answeredBy: "You", answeredAt: "2026-12-26T18:01:00Z")
                ),
                SkillQuestion(
                    id: "q2", prompt: "What should a waiting reply look like?", sectionId: "s2",
                    choices: [
                        SkillQuestionChoice(id: "c1", label: "In the thread, marked Waiting", summary: "It keeps its place and can still be edited.", recommended: true),
                        SkillQuestionChoice(id: "c2", label: "In a separate outbox", summary: "One list for every thread.", consequence: "One more place to look."),
                    ]
                ),
                SkillQuestion(
                    id: "q3", prompt: "What happens if a reply can't be sent?", sectionId: "s3",
                    choices: [
                        SkillQuestionChoice(id: "c1", label: "Keep it and say why", summary: "Try again or delete it from the thread.", recommended: true),
                        SkillQuestionChoice(id: "c2", label: "Try again every minute", summary: "Say so only after an hour."),
                    ]
                ),
            ]),
            liveSpec: SkillLiveSpecPayload(
                title: "Brief: Reply while offline",
                sections: [
                    SkillLiveSpecSection(id: "s1", heading: "Scope", body: "Reading and replying: Replies wait and send in order once you're back.", status: .draft),
                    SkillLiveSpecSection(id: "s2", heading: "Waiting replies", body: "Not decided yet.", status: .pending),
                    SkillLiveSpecSection(id: "s3", heading: "Failures", body: "Not decided yet.", status: .pending),
                ],
                markdown: "", locked: false, approveLabel: "Approve and continue", nextStepTitle: "Mock A / B / C"
            ),
            updatedAt: "2026-12-26T18:02:00Z"
        )
    }

    static func mockABCExample() -> SkillStepSession {
        SkillStepSession(
            flowId: 12, cardId: 48, stageId: "mock-abc", entry: 3, revision: 1,
            stepTitle: "Mock A / B / C", stepIndex: 3, stepCount: 5, skillName: "mock-abc", skillVersion: "builtin:0000000000000000",
            status: .waiting, primitives: [.abPicker, .liveSpec], nextStepTitle: "Build",
            abPicker: SkillABPickerPayload(
                title: "Options: Reply while offline", prompt: "How should waiting replies look in a thread?",
                options: [
                    SkillABOption(id: "A", badge: "Option A", title: "Dimmed in place", summary: "The reply sits where it will land, dimmed until it's sent.",
                                  pros: ["Nothing moves when it sends"], cons: ["Easy to miss in a long thread"], recommended: true),
                    SkillABOption(id: "B", badge: "Option B", title: "Tray above the text field", summary: "Waiting replies stack above the field, newest last.",
                                  pros: ["Always in view", "Reorder before sending"], cons: ["Takes room from the thread"]),
                    SkillABOption(id: "C", badge: "Option C", title: "One line at the end", summary: "A line says how many replies are waiting. Tap to read them.",
                                  pros: ["Takes the least room"], cons: ["One more tap to edit"]),
                ]
            ),
            updatedAt: "2026-12-26T18:04:30Z"
        )
    }

    /// What the server does with an action, played back on the examples above.
    internal func answeringDemo(_ action: SkillStepAction) -> SkillStepSession {
        var next = self
        next.revision += 1
        switch action {
        case let .answerQuestion(_, id, choiceId, customText, decideForMe):
            guard var card = next.questionCard, let at = card.questions.firstIndex(where: { $0.id == id }) else { return self }
            let question = card.questions[at]
            let chosen = question.choices.first { decideForMe ? $0.recommended == true : $0.id == choiceId }
            card.questions[at].answer = SkillQuestionAnswer(choiceId: chosen?.id, customText: customText, decidedForMe: decideForMe,
                                                            answeredBy: "You", answeredAt: updatedAt)
            if let section = next.liveSpec?.sections.firstIndex(where: { $0.id == question.sectionId }) {
                next.liveSpec?.sections[section].body = [chosen?.label, chosen?.summary, customText].compactMap { $0 }.joined(separator: ": ")
                next.liveSpec?.sections[section].status = .draft
            }
            card.currentIndex = card.questions.firstIndex { $0.answer == nil } ?? card.questions.count - 1
            next.status = card.allAnswered ? .ready : .waiting
            next.questionCard = card
        case .approveSpec:
            guard questionCard?.allAnswered == true else { return self }
            for at in next.liveSpec?.sections.indices ?? 0..<0 { next.liveSpec?.sections[at].status = .locked }
            next.liveSpec?.locked = true
            next.status = .handedOff
        case let .selectOption(_, optionId, lockAndContinue):
            next.abPicker?.selectedOptionId = optionId
            next.abPicker?.locked = lockAndContinue
            next.status = lockAndContinue ? .handedOff : .ready
        }
        return next
    }
}
