import Foundation

/// Composable native thread UI primitives that any built-in, project, or community skill
/// can declare in its manifest or step contract (matches `SKILL_UI_PRIMITIVES` in TS).
public enum SkillUIPrimitive: Hashable, Codable, Sendable {
    case questionCard
    case liveSpec
    case abPicker
    case diffTriage
    case approvalGate
    case screenshotGallery
    case secretInput
    case unknown(String)

    public var rawValue: String {
        switch self {
        case .questionCard: return "question-card"
        case .liveSpec: return "live-spec"
        case .abPicker: return "ab-picker"
        case .diffTriage: return "diff-triage"
        case .approvalGate: return "approval-gate"
        case .screenshotGallery: return "screenshot-gallery"
        case .secretInput: return "secret-input"
        case .unknown(let value): return value
        }
    }

    public init(rawValue: String) {
        switch rawValue {
        case "question-card": self = .questionCard
        case "live-spec": self = .liveSpec
        case "ab-picker": self = .abPicker
        case "diff-triage": self = .diffTriage
        case "approval-gate": self = .approvalGate
        case "screenshot-gallery": self = .screenshotGallery
        case "secret-input": self = .secretInput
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

    public static let allStandard: [SkillUIPrimitive] = [
        .questionCard, .liveSpec, .abPicker, .diffTriage, .approvalGate, .screenshotGallery, .secretInput,
    ]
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
    public let previewHint: String?

    public init(
        id: String,
        badge: String,
        title: String,
        summary: String,
        pros: [String],
        cons: [String],
        recommended: Bool? = nil,
        previewHint: String? = nil
    ) {
        self.id = id
        self.badge = badge
        self.title = title
        self.summary = summary
        self.pros = pros
        self.cons = cons
        self.recommended = recommended
        self.previewHint = previewHint
    }
}

public struct SkillABPickerPayload: Hashable, Codable, Sendable {
    public let pageSlug: String?
    public let title: String
    public let prompt: String
    public let options: [SkillABOption]
    public var selectedOptionId: String?
    public var locked: Bool

    public init(
        pageSlug: String?,
        title: String,
        prompt: String,
        options: [SkillABOption],
        selectedOptionId: String? = nil,
        locked: Bool = false
    ) {
        self.pageSlug = pageSlug
        self.title = title
        self.prompt = prompt
        self.options = options
        self.selectedOptionId = selectedOptionId
        self.locked = locked
    }

    public var selectedOption: SkillABOption? {
        options.first { $0.id == selectedOptionId } ?? options.first
    }
}

public struct SkillDiffFinding: Identifiable, Hashable, Codable, Sendable {
    public enum Severity: String, Codable, Sendable { case high, medium, low }
    public enum Decision: String, Codable, Sendable { case pending, accept, fix, dismiss }

    public let id: String
    public let title: String
    public let severity: Severity
    public let file: String
    public let line: Int?
    public let detail: String
    public var decision: Decision

    public init(id: String, title: String, severity: Severity, file: String, line: Int?, detail: String, decision: Decision = .pending) {
        self.id = id
        self.title = title
        self.severity = severity
        self.file = file
        self.line = line
        self.detail = detail
        self.decision = decision
    }
}

public struct SkillDiffTriagePayload: Hashable, Codable, Sendable {
    public let summary: String
    public let filesChanged: Int
    public let additions: Int
    public let deletions: Int
    public var findings: [SkillDiffFinding]

    public init(summary: String, filesChanged: Int, additions: Int, deletions: Int, findings: [SkillDiffFinding]) {
        self.summary = summary
        self.filesChanged = filesChanged
        self.additions = additions
        self.deletions = deletions
        self.findings = findings
    }

    public var fixCount: Int { findings.filter { $0.decision == .fix }.count }
    public var resolvedCount: Int { findings.filter { $0.decision != .pending }.count }
}

public struct SkillApprovalFact: Identifiable, Hashable, Codable, Sendable {
    public var id: String { label + ":" + value }
    public let label: String
    public let value: String

    public init(label: String, value: String) {
        self.label = label
        self.value = value
    }
}

public struct SkillApprovalCheck: Identifiable, Hashable, Codable, Sendable {
    public enum Status: String, Codable, Sendable { case passed, failed, running, pending }
    public var id: String { name }
    public let name: String
    public let status: Status
    public let detail: String?

    public init(name: String, status: Status, detail: String? = nil) {
        self.name = name
        self.status = status
        self.detail = detail
    }
}

public struct SkillApprovalGatePayload: Hashable, Codable, Sendable {
    public let outcome: String
    public let summary: String
    public let facts: [SkillApprovalFact]
    public let checks: [SkillApprovalCheck]
    public let requiresPasskey: Bool
    public var approved: Bool
    public var approvedBy: String?
    public var approvedAt: String?
    public let digest: String

    public init(
        outcome: String,
        summary: String,
        facts: [SkillApprovalFact],
        checks: [SkillApprovalCheck],
        requiresPasskey: Bool,
        approved: Bool = false,
        approvedBy: String? = nil,
        approvedAt: String? = nil,
        digest: String
    ) {
        self.outcome = outcome
        self.summary = summary
        self.facts = facts
        self.checks = checks
        self.requiresPasskey = requiresPasskey
        self.approved = approved
        self.approvedBy = approvedBy
        self.approvedAt = approvedAt
        self.digest = digest
    }

    public var hasFailedCheck: Bool { checks.contains { $0.status == .failed } }
}

public struct SkillScreenshotCapture: Identifiable, Hashable, Codable, Sendable {
    public enum Device: String, Codable, Sendable { case mac, iphone, web }
    public let id: String
    public let device: Device
    public let viewport: String
    public let caption: String
    public let href: String?
    public let verified: Bool
    public let capturedAt: String

    public init(id: String, device: Device, viewport: String, caption: String, href: String? = nil, verified: Bool, capturedAt: String) {
        self.id = id
        self.device = device
        self.viewport = viewport
        self.caption = caption
        self.href = href
        self.verified = verified
        self.capturedAt = capturedAt
    }
}

public struct SkillScreenshotGalleryPayload: Hashable, Codable, Sendable {
    public let title: String
    public let captures: [SkillScreenshotCapture]

    public init(title: String, captures: [SkillScreenshotCapture]) {
        self.title = title
        self.captures = captures
    }
}

public struct SkillSecretInputPayload: Hashable, Codable, Sendable {
    public enum Destination: String, Codable, Sendable, CaseIterable {
        case keychain, env, github
        public var label: String {
            switch self {
            case .keychain: return "Mac Keychain"
            case .env: return "Project .env (gitignored)"
            case .github: return "GitHub Secret"
            }
        }
    }
    public let secretName: String
    public let label: String
    public let why: String
    public var destination: Destination
    public var onePasswordRef: String?
    public var saved: Bool
    public let macOnlyNote: String?

    public init(
        secretName: String,
        label: String,
        why: String,
        destination: Destination = .keychain,
        onePasswordRef: String? = nil,
        saved: Bool = false,
        macOnlyNote: String? = nil
    ) {
        self.secretName = secretName
        self.label = label
        self.why = why
        self.destination = destination
        self.onePasswordRef = onePasswordRef
        self.saved = saved
        self.macOnlyNote = macOnlyNote
    }
}

// MARK: - Skill Step Session

public struct SkillStepSession: Identifiable, Hashable, Codable, Sendable {
    public enum Status: String, Codable, Sendable {
        case waiting
        case ready
        case locked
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
    public let model: String?
    public var status: Status
    public let primitives: [SkillUIPrimitive]
    public let nextStepTitle: String?
    public var questionCard: SkillQuestionCardPayload?
    public var liveSpec: SkillLiveSpecPayload?
    public var abPicker: SkillABPickerPayload?
    public var diffTriage: SkillDiffTriagePayload?
    public var approvalGate: SkillApprovalGatePayload?
    public var screenshotGallery: SkillScreenshotGalleryPayload?
    public var secretInput: SkillSecretInputPayload?
    public var lockedOutputs: [String: String]?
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
        model: String? = nil,
        status: Status,
        primitives: [SkillUIPrimitive],
        nextStepTitle: String? = nil,
        questionCard: SkillQuestionCardPayload? = nil,
        liveSpec: SkillLiveSpecPayload? = nil,
        abPicker: SkillABPickerPayload? = nil,
        diffTriage: SkillDiffTriagePayload? = nil,
        approvalGate: SkillApprovalGatePayload? = nil,
        screenshotGallery: SkillScreenshotGalleryPayload? = nil,
        secretInput: SkillSecretInputPayload? = nil,
        lockedOutputs: [String: String]? = nil,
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
        self.model = model
        self.status = status
        self.primitives = primitives
        self.nextStepTitle = nextStepTitle
        self.questionCard = questionCard
        self.liveSpec = liveSpec
        self.abPicker = abPicker
        self.diffTriage = diffTriage
        self.approvalGate = approvalGate
        self.screenshotGallery = screenshotGallery
        self.secretInput = secretInput
        self.lockedOutputs = lockedOutputs
        self.updatedAt = updatedAt
    }

    /// Deterministic local state transition for offline demos, tests, and optimistic UI updates.
    public func applying(_ action: SkillStepAction, actor: String = "You", timestamp: String = "2026-12-26T18:05:00Z") -> SkillStepSession {
        var next = self
        next.revision += 1
        next.updatedAt = timestamp
        switch action {
        case let .answerQuestion(_, questionId, choiceId, customText, decideForMe):
            guard var card = next.questionCard,
                  let idx = card.questions.firstIndex(where: { $0.id == questionId }) else { return next }
            let question = card.questions[idx]
            let resolvedChoiceId: String? = decideForMe
                ? (question.choices.first { $0.recommended == true }?.id ?? question.choices.first?.id)
                : choiceId
            let trimmedCustom = customText?.trimmingCharacters(in: .whitespacesAndNewlines)
            card.questions[idx].answer = SkillQuestionAnswer(
                choiceId: resolvedChoiceId,
                customText: trimmedCustom?.isEmpty == true ? nil : trimmedCustom,
                decidedForMe: decideForMe,
                answeredBy: actor,
                answeredAt: timestamp
            )
            if var spec = next.liveSpec, let secId = question.sectionId,
               let secIdx = spec.sections.firstIndex(where: { $0.id == secId }) {
                let chosen = resolvedChoiceId.flatMap { id in question.choices.first { $0.id == id } }
                let summary = chosen.map { "\($0.label)\($0.summary.map { " — \($0)" } ?? "")" } ?? (trimmedCustom ?? "")
                spec.sections[secIdx].body = decideForMe ? "\(summary) (Recommended default)" : summary
                spec.sections[secIdx].status = .draft
                spec.markdown = (["# \(spec.title)", ""] + spec.sections.flatMap { ["## \($0.heading)", $0.body, ""] }).joined(separator: "\n")
                next.liveSpec = spec
            }
            if let nextOpen = card.questions.firstIndex(where: { $0.answer == nil }) {
                card.currentIndex = nextOpen
                next.status = .waiting
            } else {
                card.currentIndex = max(0, card.questions.count - 1)
                next.status = .ready
            }
            next.questionCard = card
        case .approveSpec:
            if var spec = next.liveSpec {
                for i in spec.sections.indices { spec.sections[i].status = .locked }
                spec.locked = true
                spec.lockedAt = timestamp
                spec.digest = spec.digest ?? "b84f19c2e0a173d4"
                next.liveSpec = spec
                next.lockedOutputs = ["brief": spec.markdown]
            }
            next.status = .handedOff
        case let .selectOption(_, optionId, lockAndContinue):
            if var picker = next.abPicker {
                picker.selectedOptionId = optionId
                if lockAndContinue {
                    picker.locked = true
                    next.status = .handedOff
                    if let opt = picker.options.first(where: { $0.id == optionId }) {
                        next.lockedOutputs = ["chosenOption": "\(opt.badge): \(opt.title)"]
                    }
                } else {
                    next.status = .ready
                }
                next.abPicker = picker
            }
        case let .triageFinding(_, findingId, decision):
            if var triage = next.diffTriage,
               let idx = triage.findings.firstIndex(where: { $0.id == findingId }) {
                triage.findings[idx].decision = decision
                next.status = triage.findings.allSatisfy { $0.decision != .pending } ? .ready : .waiting
                next.diffTriage = triage
            }
        case .completeTriage:
            next.status = .handedOff
        case let .approveGate(_, confirmationDigest):
            if var gate = next.approvalGate, gate.digest == confirmationDigest, !gate.hasFailedCheck {
                gate.approved = true
                gate.approvedBy = actor
                gate.approvedAt = timestamp
                next.approvalGate = gate
                next.status = .handedOff
                next.lockedOutputs = ["approvalDigest": gate.digest]
            }
        case let .confirmSecret(_, destination, onePasswordRef):
            if var secret = next.secretInput {
                secret.destination = destination
                secret.onePasswordRef = onePasswordRef
                secret.saved = true
                next.secretInput = secret
                next.status = .ready
            }
        }
        return next
    }
}

public enum SkillStepAction: Sendable, Equatable, Encodable {
    case answerQuestion(expectedRevision: Int, questionId: String, choiceId: String?, customText: String?, decideForMe: Bool)
    case approveSpec(expectedRevision: Int)
    case selectOption(expectedRevision: Int, optionId: String, lockAndContinue: Bool)
    case triageFinding(expectedRevision: Int, findingId: String, decision: SkillDiffFinding.Decision)
    case completeTriage(expectedRevision: Int)
    case approveGate(expectedRevision: Int, confirmationDigest: String)
    case confirmSecret(expectedRevision: Int, destination: SkillSecretInputPayload.Destination, onePasswordRef: String?)

    private enum CodingKeys: String, CodingKey {
        case action, expectedRevision, questionId, choiceId, customText, decideForMe
        case optionId, lockAndContinue, findingId, decision, confirmationDigest, destination, onePasswordRef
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
        case let .triageFinding(rev, findingId, decision):
            try c.encode("triage-finding", forKey: .action)
            try c.encode(rev, forKey: .expectedRevision)
            try c.encode(findingId, forKey: .findingId)
            try c.encode(decision, forKey: .decision)
        case let .completeTriage(rev):
            try c.encode("complete-triage", forKey: .action)
            try c.encode(rev, forKey: .expectedRevision)
        case let .approveGate(rev, digest):
            try c.encode("approve-gate", forKey: .action)
            try c.encode(rev, forKey: .expectedRevision)
            try c.encode(digest, forKey: .confirmationDigest)
        case let .confirmSecret(rev, destination, onePasswordRef):
            try c.encode("confirm-secret", forKey: .action)
            try c.encode(rev, forKey: .expectedRevision)
            try c.encode(destination, forKey: .destination)
            try c.encodeIfPresent(onePasswordRef, forKey: .onePasswordRef)
        }
    }

    public var jsonObject: [String: Any] {
        switch self {
        case let .answerQuestion(rev, qid, choiceId, customText, decideForMe):
            var dict: [String: Any] = ["action": "answer-question", "expectedRevision": rev, "questionId": qid]
            if let choiceId { dict["choiceId"] = choiceId }
            if let customText { dict["customText"] = customText }
            if decideForMe { dict["decideForMe"] = true }
            return dict
        case let .approveSpec(rev):
            return ["action": "approve-spec", "expectedRevision": rev]
        case let .selectOption(rev, optionId, lock):
            return ["action": "select-option", "expectedRevision": rev, "optionId": optionId, "lockAndContinue": lock]
        case let .triageFinding(rev, findingId, decision):
            return ["action": "triage-finding", "expectedRevision": rev, "findingId": findingId, "decision": decision.rawValue]
        case let .completeTriage(rev):
            return ["action": "complete-triage", "expectedRevision": rev]
        case let .approveGate(rev, digest):
            return ["action": "approve-gate", "expectedRevision": rev, "confirmationDigest": digest]
        case let .confirmSecret(rev, destination, opRef):
            var dict: [String: Any] = ["action": "confirm-secret", "expectedRevision": rev, "destination": destination.rawValue]
            if let opRef { dict["onePasswordRef"] = opRef }
            return dict
        }
    }
}

// MARK: - Customizable Workflow Presets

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

    public init(id: String, templateId: String, name: String, tagline: String, about: String, symbol: String, steps: [WorkflowPresetStep]) {
        self.id = id
        self.templateId = templateId
        self.name = name
        self.tagline = tagline
        self.about = about
        self.symbol = symbol
        self.steps = steps
    }

    public static let builtInPresets: [WorkflowPresetSummary] = [
        WorkflowPresetSummary(
            id: "new-feature",
            templateId: "t-new-feature",
            name: "New Feature",
            tagline: "Research, interrogate requirements, compare A/B/C mocks, build, review, and launch.",
            about: "Six modular steps from research through Grill Me, Mock A / B / C, Build, Review, and Launch.",
            symbol: "sparkles",
            steps: [
                WorkflowPresetStep(id: "research", title: "Research", kind: "report", symbol: "magnifyingglass", summary: "Investigate codebase and constraints"),
                WorkflowPresetStep(id: "grill-me", title: "Grill Me", kind: "skill", symbol: "bubble.left.and.text.bubble.right", skillName: "grill-me", primitives: [.questionCard, .liveSpec], summary: "Interrogate requirements and lock a brief"),
                WorkflowPresetStep(id: "mock-abc", title: "Mock A / B / C", kind: "skill", symbol: "square.grid.3x1.below.line.grid.1x2", skillName: "mock-abc", primitives: [.abPicker, .liveSpec], summary: "Compare A/B/C UX options on Canvas"),
                WorkflowPresetStep(id: "build", title: "Build", kind: "task", symbol: "hammer", summary: "Implement against the locked brief and option"),
                WorkflowPresetStep(id: "review", title: "Review", kind: "skill", symbol: "checklist", skillName: "review-triage", primitives: [.diffTriage, .screenshotGallery], summary: "Cross-model findings triage"),
                WorkflowPresetStep(id: "launch", title: "Launch", kind: "skill", symbol: "checkmark.seal", skillName: "launch-gate", primitives: [.screenshotGallery, .approvalGate], summary: "Verification and approval gate"),
            ]
        ),
        WorkflowPresetSummary(
            id: "bug-fix",
            templateId: "t-bug-fix",
            name: "Bug Fix",
            tagline: "Reproduce root cause, apply a targeted fix, triage review findings, and ship.",
            about: "Four modular steps: Reproduce & Diagnose, Fix, Review, and Launch.",
            symbol: "ladybug",
            steps: [
                WorkflowPresetStep(id: "reproduce", title: "Reproduce & Diagnose", kind: "report", symbol: "magnifyingglass", summary: "Isolate root cause and regression test"),
                WorkflowPresetStep(id: "fix", title: "Fix", kind: "task", symbol: "hammer", summary: "Apply minimal fix and regression test"),
                WorkflowPresetStep(id: "review", title: "Review", kind: "skill", symbol: "checklist", skillName: "review-triage", primitives: [.diffTriage, .screenshotGallery], summary: "Check edge cases and side effects"),
                WorkflowPresetStep(id: "launch", title: "Launch", kind: "skill", symbol: "checkmark.seal", skillName: "launch-gate", primitives: [.screenshotGallery, .approvalGate], summary: "Verify checks and approve ship"),
            ]
        ),
        WorkflowPresetSummary(
            id: "refactor",
            templateId: "t-refactor",
            name: "Refactor",
            tagline: "Lock invariants first with Grill Me, refactor cleanly, verify parity, and ship.",
            about: "Four modular steps: Scope & Risks (Grill Me), Refactor, Review, and Launch.",
            symbol: "arrow.triangle.2.circlepath",
            steps: [
                WorkflowPresetStep(id: "grill-me", title: "Scope & Risks", kind: "skill", symbol: "bubble.left.and.text.bubble.right", skillName: "grill-me", primitives: [.questionCard, .liveSpec], summary: "Lock invariants and blast radius"),
                WorkflowPresetStep(id: "refactor", title: "Refactor", kind: "task", symbol: "hammer", summary: "Restructure code cleanly"),
                WorkflowPresetStep(id: "review", title: "Review", kind: "skill", symbol: "checklist", skillName: "review-triage", primitives: [.diffTriage, .screenshotGallery], summary: "Verify zero behavior regressions"),
                WorkflowPresetStep(id: "launch", title: "Launch", kind: "skill", symbol: "checkmark.seal", skillName: "launch-gate", primitives: [.screenshotGallery, .approvalGate], summary: "Verification and approval gate"),
            ]
        ),
    ]
}

// MARK: - Realistic Demo & Test Fixtures

public extension SkillStepSession {
    static func grillMeExample() -> SkillStepSession {
        SkillStepSession(
            flowId: 12,
            cardId: 48,
            stageId: "grill-me",
            entry: 2,
            revision: 2,
            stepTitle: "Grill Me",
            stepIndex: 2,
            stepCount: 6,
            skillName: "grill-me",
            skillVersion: "builtin:9d4f2a1c8e30b712",
            model: "Claude Sonnet 5.6",
            status: .waiting,
            primitives: [.questionCard, .liveSpec],
            nextStepTitle: "Mock A / B / C",
            questionCard: SkillQuestionCardPayload(
                currentIndex: 1,
                questions: [
                    SkillQuestion(
                        id: "scope",
                        prompt: "What should ship in the first release of offline thread sync?",
                        context: "Research found local SwiftData caching already exists on iPhone, while Mac reads directly from SQLite.",
                        sectionId: "goal",
                        choices: [
                            SkillQuestionChoice(id: "core-flow", label: "Read & queue replies offline on Mac and iPhone", summary: "Keep drafts safe while disconnected and replay in order on reconnect.", recommended: true, consequence: "Ships fast with zero merge conflicts."),
                            SkillQuestionChoice(id: "full-edit", label: "Full offline workflow editing and step reordering", summary: "Cache full edit schemas locally and reconcile conflicts later.", consequence: "Adds conflict resolution UI before launch."),
                        ],
                        answer: SkillQuestionAnswer(choiceId: "core-flow", customText: nil, decidedForMe: false, answeredBy: "Alex", answeredAt: "2026-12-26T18:01:00Z")
                    ),
                    SkillQuestion(
                        id: "surfaces",
                        prompt: "How should live requirement updates appear on iPhone while answering?",
                        context: "Compact 390pt screens have limited height when the keyboard is open.",
                        sectionId: "surfaces",
                        choices: [
                            SkillQuestionChoice(id: "compact-pill", label: "Collapsible brief pill above the question", summary: "Tap to expand the full Requirements Brief sheet anytime without leaving the thread.", recommended: true, consequence: "Keeps the active question and choices above the fold."),
                            SkillQuestionChoice(id: "always-inline", label: "Always show the full brief inline above the card", summary: "Scroll down to reach choices once the brief grows.", consequence: "Requires scrolling on 390pt screens."),
                            SkillQuestionChoice(id: "tab-switch", label: "Switch between Questions and Brief segments", summary: "Use a top segmented control to flip between both views.", consequence: "One extra tap to preview updates."),
                        ],
                        answer: nil
                    ),
                    SkillQuestion(
                        id: "guardrails",
                        prompt: "How should the Launch step gate shipping to production?",
                        sectionId: "guardrails",
                        choices: [
                            SkillQuestionChoice(id: "passkey", label: "Require Touch ID / Face ID bound to the brief digest", summary: "Shows verified Mac and iPhone captures beside exact checks.", recommended: true, consequence: "Matches Toolroll's passkey approval contract."),
                            SkillQuestionChoice(id: "review-only", label: "Standard review without biometric step-up", summary: "Confirm with one tap after checks pass.", consequence: "Lower friction for internal prototypes."),
                        ],
                        answer: nil
                    ),
                ]
            ),
            liveSpec: SkillLiveSpecPayload(
                title: "Requirements Brief · Offline Thread Sync",
                subtitle: "Updates live as you answer",
                sections: [
                    SkillLiveSpecSection(id: "overview", heading: "Summary", body: "Allow Mac and iPhone users to read active threads and queue replies cleanly when disconnected.", status: .draft),
                    SkillLiveSpecSection(id: "goal", heading: "Scope & Goal", body: "Read & queue replies offline on Mac and iPhone — Keep drafts safe while disconnected and replay in order on reconnect.", status: .draft),
                    SkillLiveSpecSection(id: "surfaces", heading: "iPhone Ergonomics", body: "Awaiting your decision on how the live brief appears while answering.", status: .pending),
                    SkillLiveSpecSection(id: "guardrails", heading: "Launch Gate", body: "Awaiting your decision on biometric step-up.", status: .pending),
                ],
                markdown: "# Requirements Brief · Offline Thread Sync\n\n## Summary\nAllow Mac and iPhone users to read active threads and queue replies cleanly when disconnected.\n\n## Scope & Goal\nRead & queue replies offline on Mac and iPhone — Keep drafts safe while disconnected and replay in order on reconnect.",
                locked: false,
                lockedAt: nil,
                digest: nil,
                approveLabel: "Approve & Continue",
                nextStepTitle: "Mock A / B / C"
            ),
            updatedAt: "2026-12-26T18:02:00Z"
        )
    }

    static func mockABCExample() -> SkillStepSession {
        SkillStepSession(
            flowId: 12,
            cardId: 48,
            stageId: "mock-abc",
            entry: 3,
            revision: 1,
            stepTitle: "Mock A / B / C",
            stepIndex: 3,
            stepCount: 6,
            skillName: "mock-abc",
            skillVersion: "builtin:41c8e0b27a159d03",
            model: "Gemini 3.1 Pro",
            status: .ready,
            primitives: [.abPicker, .liveSpec],
            nextStepTitle: "Build",
            liveSpec: SkillLiveSpecPayload(
                title: "Locked Requirements Brief",
                subtitle: "Handed off from Grill Me",
                sections: [
                    SkillLiveSpecSection(id: "goal", heading: "Scope & Goal", body: "Read & queue replies offline on Mac and iPhone; replay in order on reconnect.", status: .locked),
                    SkillLiveSpecSection(id: "surfaces", heading: "iPhone Ergonomics", body: "Collapsible brief pill above the active question card.", status: .locked),
                    SkillLiveSpecSection(id: "guardrails", heading: "Launch Gate", body: "Touch ID / Face ID bound to the brief digest.", status: .locked),
                ],
                markdown: "# Locked Requirements Brief\n\n- Read & queue replies offline on Mac and iPhone\n- Collapsible brief pill on iPhone, optional side inspector on Mac\n- Touch ID / Face ID approval gate at Launch",
                locked: true,
                lockedAt: "2026-12-26T18:04:00Z",
                digest: "b84f19c2e0a173d4",
                approveLabel: "Continue to Build",
                nextStepTitle: "Build"
            ),
            abPicker: SkillABPickerPayload(
                pageSlug: "offline-thread-sync-options",
                title: "UX Options · Offline Thread Sync",
                prompt: "Compare three directions on Toolroll Canvas Pages and lock one for Build.",
                options: [
                    SkillABOption(
                        id: "A",
                        badge: "Option A",
                        title: "Inline Thread Cards + Collapsible Pill",
                        summary: "Anchor every modular step quietly inside the thread. On iPhone a single pill expands the live brief; on Mac an optional side inspector stays pinned beside the conversation.",
                        pros: ["Zero context switch out of the thread", "Active question and choices fit cleanly above the fold on 390pt iPhone"],
                        cons: ["Long briefs expand into a sheet on phone"],
                        recommended: true,
                        previewHint: "Quiet step header · Tappable choices · Collapsible brief pill"
                    ),
                    SkillABOption(
                        id: "B",
                        badge: "Option B",
                        title: "Tall Step Sheet Drawer",
                        summary: "Present each skill step in a large detent modal sheet with a fixed bottom action bar.",
                        pros: ["Dedicated full-height workspace per step", "Clear visual boundary between steps"],
                        cons: ["Covers recent thread replies while answering"],
                        recommended: false,
                        previewHint: "Large detent modal · Bottom capsule CTA"
                    ),
                    SkillABOption(
                        id: "C",
                        badge: "Option C",
                        title: "Always-Split Canvas Workbench",
                        summary: "Keep the artifact canvas permanently open beside the thread on Mac and toggle via top segments on iPhone.",
                        pros: ["Artifact is always visible without a toggle on desktop", "Familiar Chat / Canvas layout"],
                        cons: ["Heavier chrome for quick single-decision steps"],
                        recommended: false,
                        previewHint: "Two-pane split · Segmented phone switcher"
                    ),
                ],
                selectedOptionId: "A",
                locked: false
            ),
            updatedAt: "2026-12-26T18:04:30Z"
        )
    }

    static func reviewAndLaunchExample() -> SkillStepSession {
        SkillStepSession(
            flowId: 12,
            cardId: 48,
            stageId: "review",
            entry: 5,
            revision: 1,
            stepTitle: "Review & Launch",
            stepIndex: 5,
            stepCount: 6,
            skillName: "review-triage",
            skillVersion: "builtin:77a1d4f920e8c311",
            model: "Claude Opus 5.6",
            status: .waiting,
            primitives: [.diffTriage, .screenshotGallery, .approvalGate],
            nextStepTitle: "Done",
            diffTriage: SkillDiffTriagePayload(
                summary: "Cross-model inspection across Mac, iPhone, and backend runtime",
                filesChanged: 14,
                additions: 612,
                deletions: 48,
                findings: [
                    SkillDiffFinding(
                        id: "f1",
                        title: "Preserve queued draft order across reconnect",
                        severity: .high,
                        file: "ios/ToolrollCompanion/DirectChatView.swift",
                        line: 214,
                        detail: "Sort queued offline messages by monotonic local sequence before flushing to prevent out-of-order replay.",
                        decision: .accept
                    ),
                    SkillDiffFinding(
                        id: "f2",
                        title: "Keep collapsible pill touch target at 44pt",
                        severity: .medium,
                        file: "swift/ToolrollShared/Sources/ToolrollSharedUI/SkillThreadStepView.swift",
                        line: 118,
                        detail: "Ensure the compact Live Brief pill meets Apple HIG 44pt minimum hit area on iPhone.",
                        decision: .pending
                    ),
                ]
            ),
            approvalGate: SkillApprovalGatePayload(
                outcome: "Ship Offline Thread Sync (v0.9.235)",
                summary: "All project checks passed and Mac + iPhone captures are verified against the locked brief.",
                facts: [
                    SkillApprovalFact(label: "Workflow", value: "New Feature · 6 modular steps"),
                    SkillApprovalFact(label: "Locked Brief", value: "b84f19c2e0a173d4"),
                    SkillApprovalFact(label: "Chosen Option", value: "Option A · Inline Thread Cards"),
                ],
                checks: [
                    SkillApprovalCheck(name: "Typecheck & focused Vitest suites (183 tests)", status: .passed),
                    SkillApprovalCheck(name: "ToolrollShared & Mac Swift tests", status: .passed),
                    SkillApprovalCheck(name: "Mac 1440×900 & iPhone 390×844 light/dark captures", status: .passed),
                ],
                requiresPasskey: true,
                approved: false,
                digest: "f39e8c12a07b4d55"
            ),
            screenshotGallery: SkillScreenshotGalleryPayload(
                title: "Verification Captures",
                captures: [
                    SkillScreenshotCapture(id: "s1", device: .mac, viewport: "1440×900", caption: "Grill Me + Live Brief inspector", verified: true, capturedAt: "2026-12-26T18:08:00Z"),
                    SkillScreenshotCapture(id: "s2", device: .iphone, viewport: "390×844", caption: "iPhone compact pill + choices", verified: true, capturedAt: "2026-12-26T18:08:12Z"),
                    SkillScreenshotCapture(id: "s3", device: .mac, viewport: "1440×900", caption: "Mock A / B / C Canvas picker", verified: true, capturedAt: "2026-12-26T18:08:25Z"),
                ]
            ),
            updatedAt: "2026-12-26T18:09:00Z"
        )
    }

    static func secretInputExample() -> SkillStepSession {
        SkillStepSession(
            flowId: 12,
            cardId: 49,
            stageId: "connect-api",
            entry: 1,
            revision: 1,
            stepTitle: "Connect API Credential",
            stepIndex: 1,
            stepCount: 3,
            skillName: "api-deploy",
            skillVersion: "builtin:209a8b14ce31f001",
            model: nil,
            status: .waiting,
            primitives: [.secretInput],
            nextStepTitle: "Launch",
            secretInput: SkillSecretInputPayload(
                secretName: "STRIPE_WEBHOOK_SECRET",
                label: "Stripe signing secret",
                why: "Needed to verify webhook signatures before enabling live deliveries.",
                destination: .keychain,
                onePasswordRef: nil,
                saved: false,
                macOnlyNote: "Enter secret values on your Mac, or link a 1Password reference (op://vault/item/field)."
            ),
            updatedAt: "2026-12-26T18:10:00Z"
        )
    }
}

public struct SkillStepReadResponse: Codable, Equatable, Sendable {
    public let session: SkillStepSession?
    public init(session: SkillStepSession?) { self.session = session }
}

public struct SkillStepActionResponse: Codable, Equatable, Sendable {
    public let session: SkillStepSession
    public let nextSession: SkillStepSession?
    public let movedTo: String?
    public init(session: SkillStepSession, nextSession: SkillStepSession? = nil, movedTo: String? = nil) {
        self.session = session
        self.nextSession = nextSession
        self.movedTo = movedTo
    }
}

public struct WorkflowPresetsResponse: Codable, Equatable, Sendable {
    public let presets: [WorkflowPresetSummary]
    public init(presets: [WorkflowPresetSummary]) { self.presets = presets }
}

public extension WorkflowEdit {
    /// Realistic customizable preset loaded into the blocks WorkflowEditor with live dynamic models.
    /// Supports "new-feature", "bug-fix", and "refactor" (plus their "t-" template IDs).
    static func presetExample(for presetId: String) -> WorkflowEdit {
        let normalized = presetId.hasPrefix("t-") ? String(presetId.dropFirst(2)) : presetId
        let base = try! WorkflowEdit.example("t-\(normalized)")
        let liveModelField = Field(
            path: "model",
            label: "Model",
            input: "choice",
            hint: nil,
            empty: nil,
            add: nil,
            when: nil,
            options: [
                Field.Option(label: "Project default", say: nil, set: ["model": .null]),
                Field.Option(label: "Claude Opus 5.6", say: nil, set: ["model": .string("claude:claude-opus-5-6")]),
                Field.Option(label: "Claude Sonnet 5.6", say: nil, set: ["model": .string("claude:claude-sonnet-5-6")]),
                Field.Option(label: "Gemini 3.1 Pro", say: nil, set: ["model": .string("gemini:gemini-3.1-pro")]),
            ],
            item: nil,
            min: nil,
            max: nil,
            advanced: true
        )
        var enrichedKinds: [Kind] = base.kinds.map { kind in
            guard ["skill", "task", "report", "draft"].contains(kind.kind) else { return kind }
            var fields = kind.fields
            if !fields.contains(where: { $0.path == "model" }) {
                fields.append(liveModelField)
            }
            return Kind(kind: kind.kind, label: kind.label, about: kind.about, symbol: kind.symbol, group: kind.group, needs: kind.needs, defaults: kind.defaults, fields: fields, block: kind.block)
        }
        if !enrichedKinds.contains(where: { $0.kind == "skill" }) {
            let skillBlock = Block(
                name: "Run a skill",
                does: "Runs a modular skill inside the thread and hands off its locked outputs.",
                group: "make",
                symbol: "sparkles",
                color: "make",
                how: "ai",
                gives: "Outputs",
                named: nil,
                own: nil,
                hands: ["brief", "decisions", "chosenOption", "canvasPage", "findings", "verdict", "approvalDigest", "artifact"],
                say: [Block.Say(text: "Run {skill.name?a skill}", when: nil, gives: nil)]
            )
            let skillKind = Kind(
                kind: "skill",
                label: "Run a skill",
                about: "Runs a modular, version-pinned skill natively inside the thread with interactive cards and typed output handoffs.",
                symbol: "sparkles",
                group: "agents",
                needs: nil,
                defaults: .object(["skill": .object(["name": .string("grill-me")])]),
                fields: [
                    Field(
                        path: "skill.name",
                        label: "Skill",
                        input: "choice",
                        hint: nil,
                        empty: nil,
                        add: nil,
                        when: nil,
                        options: [
                            Field.Option(label: "Grill Me", say: "Grill Me", set: ["skill.name": .string("grill-me")]),
                            Field.Option(label: "Mock A / B / C", say: "Mock A / B / C", set: ["skill.name": .string("mock-abc")]),
                            Field.Option(label: "Review", say: "Review", set: ["skill.name": .string("review-triage")]),
                            Field.Option(label: "Launch", say: "Launch", set: ["skill.name": .string("launch-gate")]),
                        ],
                        item: nil,
                        min: nil,
                        max: nil,
                        advanced: nil
                    ),
                    Field(
                        path: "instructions",
                        label: "Step guidance (optional)",
                        input: "longText",
                        hint: "Additional plain-language context for this skill step.",
                        empty: nil,
                        add: nil,
                        when: nil,
                        options: nil,
                        item: nil,
                        min: nil,
                        max: 8_000,
                        advanced: nil
                    ),
                    liveModelField,
                    Field(path: "next", label: "Then", input: "step", hint: nil, empty: "Wait here", add: nil, when: nil, options: nil, item: nil, min: nil, max: nil, advanced: true),
                    Field(path: "onFail", label: "If fixes are requested", input: "step", hint: nil, empty: "Wait here", add: nil, when: nil, options: nil, item: nil, min: nil, max: nil, advanced: true),
                ],
                block: skillBlock
            )
            enrichedKinds.insert(skillKind, at: 0)
        }

        let name: String
        let startId: String
        let stages: [WorkflowValue]
        switch normalized {
        case "bug-fix":
            name = "Bug Fix"
            startId = "reproduce"
            stages = [
                .object(["id": .string("reproduce"), "title": .string("Reproduce & Diagnose"), "kind": .string("report"),
                         "instructions": .string("Reproduce the failure, pinpoint the root cause, and list exact affected paths."),
                         "model": .string("gemini:gemini-3.1-pro"), "next": .string("fix"), "onFail": .null]),
                .object(["id": .string("fix"), "title": .string("Fix"), "kind": .string("task"),
                         "planning": .string("auto"),
                         "model": .string("claude:claude-sonnet-5-6"),
                         "instructions": .string("Apply the minimal fix with a regression test covering {{stage.reproduce}}."),
                         "next": .string("review"), "onFail": .null]),
                .object(["id": .string("review"), "title": .string("Review"), "kind": .string("skill"),
                         "skill": .object(["name": .string("review-triage"), "version": .string("builtin:77a1d4f920e8c311"),
                                           "outputs": .array([.string("findings"), .string("verdict")]),
                                           "primitives": .array([.string("diff-triage"), .string("screenshot-gallery")])]),
                         "instructions": .string("Check edge cases and side effects of the fix."),
                         "next": .string("launch"), "onFail": .string("fix")]),
                .object(["id": .string("launch"), "title": .string("Launch"), "kind": .string("skill"),
                         "skill": .object(["name": .string("launch-gate"), "version": .string("builtin:15b3e7c09a41d802"),
                                           "outputs": .array([.string("approvalDigest")]),
                                           "primitives": .array([.string("screenshot-gallery"), .string("approval-gate")])]),
                         "instructions": .string("Verify regression tests and approve ship."),
                         "next": .string("done"), "onFail": .string("fix")]),
                .object(["id": .string("done"), "title": .string("Done"), "kind": .string("done"), "next": .null, "onFail": .null]),
            ]
        case "refactor":
            name = "Refactor"
            startId = "grill-me"
            stages = [
                .object(["id": .string("grill-me"), "title": .string("Scope & Risks"), "kind": .string("skill"),
                         "skill": .object(["name": .string("grill-me"), "version": .string("builtin:9d4f2a1c8e30b712"),
                                           "outputs": .array([.string("brief"), .string("decisions")]),
                                           "primitives": .array([.string("question-card"), .string("live-spec")])]),
                         "model": .string("claude:claude-sonnet-5-6"),
                         "instructions": .string("Lock behavioral invariants and blast radius before editing code."),
                         "next": .string("refactor"), "onFail": .null]),
                .object(["id": .string("refactor"), "title": .string("Refactor"), "kind": .string("task"),
                         "planning": .string("required"),
                         "model": .string("claude:claude-opus-5-6"),
                         "instructions": .string("Restructure code cleanly while preserving every invariant in {{stage.grill-me.brief}}."),
                         "next": .string("review"), "onFail": .null]),
                .object(["id": .string("review"), "title": .string("Review"), "kind": .string("skill"),
                         "skill": .object(["name": .string("review-triage"), "version": .string("builtin:77a1d4f920e8c311"),
                                           "outputs": .array([.string("findings"), .string("verdict")]),
                                           "primitives": .array([.string("diff-triage"), .string("screenshot-gallery")])]),
                         "instructions": .string("Verify zero behavior regressions."),
                         "next": .string("launch"), "onFail": .string("refactor")]),
                .object(["id": .string("launch"), "title": .string("Launch"), "kind": .string("skill"),
                         "skill": .object(["name": .string("launch-gate"), "version": .string("builtin:15b3e7c09a41d802"),
                                           "outputs": .array([.string("approvalDigest")]),
                                           "primitives": .array([.string("screenshot-gallery"), .string("approval-gate")])]),
                         "instructions": .string("Confirm parity checks and approve ship."),
                         "next": .string("done"), "onFail": .string("refactor")]),
                .object(["id": .string("done"), "title": .string("Done"), "kind": .string("done"), "next": .null, "onFail": .null]),
            ]
        default:
            name = "New Feature"
            startId = "research"
            stages = [
                .object(["id": .string("research"), "title": .string("Research"), "kind": .string("report"),
                         "instructions": .string("Investigate codebase patterns, constraints, and existing files before scoping."),
                         "model": .string("gemini:gemini-3.1-pro"), "next": .string("grill-me"), "onFail": .null]),
                .object(["id": .string("grill-me"), "title": .string("Grill Me"), "kind": .string("skill"),
                         "skill": .object(["name": .string("grill-me"), "version": .string("builtin:9d4f2a1c8e30b712"),
                                           "outputs": .array([.string("brief"), .string("decisions")]),
                                           "primitives": .array([.string("question-card"), .string("live-spec")])]),
                         "model": .string("claude:claude-sonnet-5-6"),
                         "instructions": .string("Interrogate requirements one decision at a time and lock a Requirements Brief."),
                         "next": .string("mock-abc"), "onFail": .null]),
                .object(["id": .string("mock-abc"), "title": .string("Mock A / B / C"), "kind": .string("skill"),
                         "skill": .object(["name": .string("mock-abc"), "version": .string("builtin:41c8e0b27a159d03"),
                                           "outputs": .array([.string("chosenOption"), .string("canvasPage")]),
                                           "primitives": .array([.string("ab-picker"), .string("live-spec")])]),
                         "instructions": .string("Present three concrete UX directions on Toolroll Canvas Pages."),
                         "next": .string("build"), "onFail": .string("grill-me")]),
                .object(["id": .string("build"), "title": .string("Build"), "kind": .string("task"),
                         "planning": .string("auto"),
                         "model": .string("claude:claude-opus-5-6"),
                         "instructions": .string("Implement the feature against {{stage.grill-me.brief}} and {{stage.mock-abc.chosenOption}}."),
                         "next": .string("review"), "onFail": .null]),
                .object(["id": .string("review"), "title": .string("Review"), "kind": .string("skill"),
                         "skill": .object(["name": .string("review-triage"), "version": .string("builtin:77a1d4f920e8c311"),
                                           "outputs": .array([.string("findings"), .string("verdict")]),
                                           "primitives": .array([.string("diff-triage"), .string("screenshot-gallery")])]),
                         "instructions": .string("Cross-model diff and capture triage against the locked brief."),
                         "next": .string("launch"), "onFail": .string("build")]),
                .object(["id": .string("launch"), "title": .string("Launch"), "kind": .string("skill"),
                         "skill": .object(["name": .string("launch-gate"), "version": .string("builtin:15b3e7c09a41d802"),
                                           "outputs": .array([.string("approvalDigest")]),
                                           "primitives": .array([.string("screenshot-gallery"), .string("approval-gate")])]),
                         "instructions": .string("Verify Mac & iPhone captures and confirm ship behind Touch ID / Face ID."),
                         "next": .string("done"), "onFail": .string("build")]),
                .object(["id": .string("done"), "title": .string("Done"), "kind": .string("done"), "next": .null, "onFail": .null]),
            ]
        }

        return WorkflowEdit(
            id: "t-\(normalized)",
            project: base.project,
            projectName: "Toolroll",
            name: name,
            owner: base.owner,
            starts: "When you start a task with this preset",
            button: "Save preset",
            start: startId,
            revision: 1,
            template: true,
            readOnly: nil,
            owners: base.owners,
            kinds: enrichedKinds,
            groups: base.groups,
            stages: stages,
            startSteps: base.startSteps,
            begins: [Begin(say: "When you start a \(name) task", symbol: "sparkles", gives: "Task", step: nil, paused: nil)],
            blockGroups: base.blockGroups,
            says: nil
        )
    }

    /// Flagship 6-step New Feature preset loaded into WorkflowEditor with live dynamic models.
    static func newFeatureExample() -> WorkflowEdit {
        presetExample(for: "new-feature")
    }

    /// Saved (non-template) New Feature workflow with "Say the next step" enabled, for iPhone editor verification.
    static func savedNewFeatureExample() -> WorkflowEdit {
        let base = presetExample(for: "new-feature")
        return WorkflowEdit(
            id: "12",
            project: "toolroll",
            projectName: "Toolroll",
            name: base.name,
            owner: base.owner,
            starts: base.starts,
            button: "Save",
            start: base.start,
            revision: 3,
            template: false,
            readOnly: nil,
            owners: base.owners,
            kinds: base.kinds,
            groups: base.groups,
            stages: base.stages,
            startSteps: base.startSteps,
            begins: base.begins,
            blockGroups: base.blockGroups,
            says: true
        )
    }
}

public extension WorkflowList {
    static let skillWorkflowsExample = WorkflowList(
        projects: [.init(id: "toolroll", name: "Toolroll")],
        project: "toolroll",
        rows: [
            Row(id: "12", name: "New Feature", summary: "Research → Grill Me → Mock A / B / C → Build → Review → Launch", state: "Active · 6 steps", revision: 3, template: false, questions: ["What feature should we build?"], defaults: [""], detail: "Runs Research, interactive Grill Me interrogation, Mock A / B / C visual options, Build, Review triage, and Launch approval."),
            Row(id: "14", name: "Bug Fix", summary: "Reproduce & Diagnose → Fix → Review → Launch", state: "Active · 4 steps", revision: 1, template: false, questions: ["What broke?"], defaults: [""], detail: "Isolate root cause, ship minimal fix with regression test, review, and approve launch."),
            Row(id: "t-new-feature", name: "New Feature", summary: "6 modular steps with Grill Me and Mock A / B / C", state: "Preset", revision: 1, template: true, questions: [], defaults: [], detail: nil),
            Row(id: "t-bug-fix", name: "Bug Fix", summary: "Reproduce, fix, review, and launch", state: "Preset", revision: 1, template: true, questions: [], defaults: [], detail: nil),
            Row(id: "t-refactor", name: "Refactor", summary: "Scope & Risks (Grill Me), refactor, review, and launch", state: "Preset", revision: 1, template: true, questions: [], defaults: [], detail: nil),
        ],
        more: false,
        offset: nil,
        canAct: true
    )
}

public extension WorkflowSaid {
    static let demoUnavailable = WorkflowSaid(id: "demo", answer: .cant("Connect to your Mac to say a step.", offers: []))
}
