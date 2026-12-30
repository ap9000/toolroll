import Foundation
import Testing
@testable import ToolrollCompanionCore

@Test("ApprovalTerms decodes full decision card payload and preserves legacy fields")
func decodesApprovalTermsWithDecision() throws {
    let json = #"""
    {
      "key": "7a4e91c0b2f30000",
      "revision": "Revision of #12",
      "rows": [
        { "label": "Goal", "words": "Show learned lessons on the Knowledge page", "lines": [] },
        { "label": "Files", "words": "3 files", "lines": ["src/knowledge.ts", "src/server/pages.ts", "src/knowledge.test.ts"] }
      ],
      "warnings": ["Project checks: not sandboxed"],
      "usualLabel": "Your usual project settings",
      "usual": [{ "label": "Branch", "words": "Opens a pull request" }],
      "decision": {
        "question": "Build “Show learned lessons on the Knowledge page”?",
        "from": "Claude Opus",
        "summary": [
          "Lists waiting lessons with Keep and Drop",
          "Shows source task and project context",
          "Adds unit tests for Keep and Drop transitions"
        ],
        "planSteps": 4,
        "planFiles": 3,
        "agents": { "plan": "Claude Opus", "build": "Gemini Neon", "review": "Codex" },
        "estimateMinutes": 25,
        "risk": {
          "reach": "low",
          "undo": "low",
          "proof": "medium",
          "secrets": "high"
        },
        "unusual": ["This project protects these files: two people must approve."],
        "recommended": "approve",
        "waiting": { "index": 1, "total": 4 }
      }
    }
    """#
    let terms = try JSONDecoder().decode(ApprovalTerms.self, from: Data(json.utf8))
    #expect(terms.key == "7a4e91c0b2f30000")
    #expect(terms.warnings == ["Project checks: not sandboxed"])
    #expect(terms.rows.count == 2)

    let decision = try #require(terms.decision)
    #expect(decision.question == "Build “Show learned lessons on the Knowledge page”?")
    #expect(decision.from == "Claude Opus")
    #expect(decision.fromLine == "from Claude Opus")
    #expect(decision.summary.count == 3)
    #expect(decision.summaryBullets.count == 3)
    #expect(decision.planSteps == 4)
    #expect(decision.planFiles == 3)
    #expect(decision.planScopeLine == "4 steps · 3 files")
    #expect(decision.agents == .init(plan: "Claude Opus", build: "Gemini Neon", review: "Codex"))
    #expect(decision.estimateMinutes == 25)
    #expect(decision.executionLine == "Gemini Neon builds → Codex reviews · ~25 min")
    #expect(decision.risk == .init(reach: .low, undo: .low, proof: .medium, secrets: .high))
    #expect(decision.unusual == ["This project protects these files: two people must approve."])
    #expect(decision.recommended == .approve)
    #expect(decision.waiting == .init(index: 1, total: 4))
    #expect(decision.waitingLine == "1 of 4 waiting")
}

@Test("ApprovalTerms decodes without decision and with nullable decision fields")
func decodesAbsentAndNullableDecisionFields() throws {
    let legacyJSON = #"""
    {
      "key": "legacy-key",
      "rows": [{ "label": "Goal", "words": "Fix typo", "lines": [] }],
      "warnings": ["Project checks: not sandboxed"],
      "usualLabel": "Your usual project settings",
      "usual": []
    }
    """#
    let legacy = try JSONDecoder().decode(ApprovalTerms.self, from: Data(legacyJSON.utf8))
    #expect(legacy.decision == nil)
    #expect(legacy.warnings == ["Project checks: not sandboxed"])

    let nullableJSON = #"""
    {
      "key": "no-plan-key",
      "rows": [],
      "warnings": [],
      "usualLabel": "Your usual project settings",
      "usual": [],
      "decision": {
        "question": "Approve the new plan for “Tighten auth”?",
        "from": null,
        "summary": ["One", "Two", "Three", "Four"],
        "planSteps": null,
        "planFiles": null,
        "agents": { "plan": null, "build": "Neon", "review": null },
        "estimateMinutes": null,
        "risk": { "reach": "high", "undo": "medium", "proof": "low", "secrets": "future-level" },
        "unusual": [],
        "recommended": "replan",
        "waiting": { "index": 0, "total": 0 }
      }
    }
    """#
    let withNulls = try JSONDecoder().decode(ApprovalTerms.self, from: Data(nullableJSON.utf8))
    let decision = try #require(withNulls.decision)
    #expect(decision.from == nil)
    #expect(decision.fromLine == nil)
    #expect(decision.summaryBullets == ["One", "Two", "Three"])
    #expect(decision.planSteps == nil)
    #expect(decision.planFiles == nil)
    #expect(decision.planScopeLine == nil)
    #expect(decision.executionLine == "Neon builds")
    #expect(decision.risk.secrets == .other)
    #expect(decision.recommended == .replan)
    #expect(decision.waitingLine == nil)
}

@Test("StepCards waitingTerms carries decoded decision and executionLine omits null parts")
func stepCardsWaitingTermsCarriesDecision() throws {
    var raw = try JSONSerialization.jsonObject(with: repoFixture("engine-api/step-cards-sent-back.json")) as! [String: Any]
    func release(_ scoped: Bool?) throws -> Int? {
        var page = raw
        page["releasable"] = ["id": 3, "reason": "Pause", "digest": "shown"] as [String: Any]
        page["scopedHolds"] = scoped
        return try JSONDecoder().decode(StepCards.self, from: JSONSerialization.data(withJSONObject: page)).scopedRelease?.id
    }
    #expect(try release(nil) == nil)
    #expect(try release(true) == 3)
    var cards = raw["cards"] as! [[String: Any]]
    let approveIndex = try #require(cards.firstIndex { ($0["key"] as? String) == "approve" })
    var terms = cards[approveIndex]["terms"] as! [String: Any]
    terms["decision"] = [
        "question": "Build “Sent back task”?",
        "from": "Claude Opus",
        "summary": ["Keep API compatible"],
        "planSteps": 2,
        "planFiles": 1,
        "agents": ["plan": "Claude Opus", "build": NSNull(), "review": "Codex"],
        "estimateMinutes": 10,
        "risk": ["reach": "low", "undo": "low", "proof": "low", "secrets": "low"],
        "unusual": [],
        "recommended": "approve",
        "waiting": ["index": 2, "total": 3],
    ] as [String: Any]
    cards[approveIndex]["terms"] = terms
    raw["cards"] = cards

    let sent: [String: Any] = [
        "act": "told", "by": "Lead", "name": "Codex", "provider": "codex", "task": "list", "status": "Read",
        "text": "Use shared heights.", "answer": ["asked": "Which heights?", "from": "The approved plan", "change": true] as [String: Any]
    ]
    raw["leadAnswers"] = [["card": 164, "sent": sent] as [String: Any]]
    let data = try JSONSerialization.data(withJSONObject: raw)
    let decoded = try JSONDecoder().decode(StepCards.self, from: data)
    let answer = try #require(decoded.leadAnswers?.first)
    #expect(answer.card == 164 && answer.sent.answer?.change == true && answer.sent.text == "Use shared heights.")
    let handoff = try #require(AnswerToSendBack(scope: "first", task: decoded.task.id, note: answer.sent.text))
    #expect(handoff.matches(scope: "first", task: decoded.task.id))
    #expect(!handoff.matches(scope: "second", task: decoded.task.id))
    #expect(!handoff.matches(scope: "first", task: "different"))
    let decision = try #require(decoded.waitingTerms?.decision)
    #expect(decision.question == "Build “Sent back task”?")
    #expect(decision.executionLine == "Codex reviews · ~10 min")
    #expect(decision.planScopeLine == "2 steps · 1 file")
    #expect(decision.waitingLine == "2 of 3 waiting")

    let emptyExec = ApprovalDecision(
        question: "Q?",
        agents: .init(plan: nil, build: nil, review: nil),
        estimateMinutes: nil,
        risk: .init(reach: .low, undo: .low, proof: .low, secrets: .low)
    )
    #expect(emptyExec.executionLine == nil)
    #expect(emptyExec.risk.notable.isEmpty)
}

@Test("iPhone demo waiting plan shows Decision Card by default and preserves exact approval digest binding")
func demoWaitingPlanDefaultsToDecisionCard() throws {
    let steps = try CompanionDemoFixtures.steps(task: CompanionDemoFixtures.decideTask)
    let terms = try #require(steps.waitingTerms)
    #expect(terms.key == "7a4e91c0b2f38411aa02c9d1e4f50b77")
    let decision = try #require(terms.decision)
    #expect(!decision.question.isEmpty)
    #expect(decision.recommended == .approve)
    #expect(!decision.summaryBullets.isEmpty)
}

@Test("consentSurface keeps costs, amendments/revisions, deviations and risky access visible above Approve while folding routine settings")
func consentSurfaceKeepsConsentCriticalTermsVisible() {
    let terms = ApprovalTerms(
        key: "abcd",
        revision: "This revises build #9. One limit changes from that build: network.",
        rows: [
            .init(label: "Goal", words: "Add export endpoint"),
            .init(label: "Done when", words: "Tests pass"),
            .init(label: "Agent", words: "Claude Sonnet builds"),
            .init(label: "Network", words: "was provider only, now any host"),
            .init(label: "Files", words: "any file in the project"),
            .init(label: "May cost", words: "No spend cap · stops at its time limit (20 min without progress)"),
            .init(label: "Writes", words: "anywhere on this computer"),
            .init(label: "Checks", words: "Full (usually Default)"),
        ],
        warnings: [
            "This project protects this work: two people must approve it.",
            "Project checks: outside the sandbox.",
        ],
        usualLabel: "Your usual project settings",
        usual: [
            .init(label: "Reads", words: "only this checkout"),
            .init(label: "Time limit", words: "stops after 20 min without progress"),
        ]
    )
    let decision = ApprovalDecision(
        question: "Build “Add export”?",
        agents: .init(plan: nil, build: "Claude Sonnet", review: nil),
        risk: .init(reach: .high, undo: .low, proof: .low, secrets: .high),
        unusual: ["This project protects this work: two people must approve it."]
    )

    let surface = terms.consentSurface(decision: decision)
    #expect(surface.hasVisibleTerms)
    // Deduplicates shared warning while preserving warning only in `terms.warnings`.
    #expect(surface.warnings == [
        "This project protects this work: two people must approve it.",
        "Project checks: outside the sandbox.",
    ])
    #expect(surface.revision == "This revises build #9. One limit changes from that build: network.")
    // Keeps cost/no spend cap, revision diff, files, risky writes, and deviations visible; omits summary-only & routine usual settings.
    #expect(surface.rows.map(\.label) == ["Network", "Files", "May cost", "Writes", "Checks"])
    #expect(!surface.rows.contains { $0.label == "Reads" || $0.label == "Time limit" || $0.label == "Goal" || $0.label == "Agent" })
}

@Test("Only routine low risks fold away. Unknown levels remain visible as unknown")
func notableDecisionRisks() throws {
    let decision = try #require(CompanionDemoFixtures.steps(task: CompanionDemoFixtures.decideTask).waitingTerms?.decision)
    #expect(decision.risk.notable.isEmpty)
    let risk = ApprovalDecision.Risk(reach: .low, undo: .high, proof: .other, secrets: .medium)
    #expect(risk.notable.map(\.level) == [.high, .other, .medium])
    #expect(DecisionRiskLevel.other.spokenWord == "unknown")
}
