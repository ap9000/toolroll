import Foundation
import ToolrollShared

struct DemoTurbo {
    static let thread = "deca0000000000000000000000000001"
    static let project = "api-gateway"
    var paused = false
    var pending: [TurboRequest]
    var history: [TurboStep]

    init(now: Date = Date()) {
        func time(_ offset: TimeInterval) -> String { now.addingTimeInterval(offset).ISO8601Format() }
        let secret = "The input may contain a secret."
        let fixtures = [
            "summary", "discounts", "taxes", "shipping", "coupons", "refund", "returns", "exchanges", "balance", "totals",
            "subtotal", "tax-exempt", "store-credit", "split-payment", "cash", "card", "free-shipping", "shipping-rates",
            "credits", "gift-cards", "delivery", "pickup", "billing", "payments", "rounding", "fees", "invoice", "receipt"
        ].map { "tests/fixtures/checkout/legacy-\($0).json" }.joined(separator: " ")
        pending = [
            TurboRequest(id: 5, digest: "demo-push", title: "git push origin checkout",
                         reason: "This would send work off this computer. The chat has no connection to GitHub; use Ship instead.",
                         detail: #"{"tool":"Bash","input":{"command":"git push origin checkout"}}"#, hidden: false, askedAt: time(-45)),
            TurboRequest(id: 6, digest: "demo-delete", title: "Delete old checkout fixtures",
                         reason: "This would delete work.",
                         detail: #"{"tool":"Bash","input":{"command":"rm \#(fixtures)"}}"#,
                         hidden: false, askedAt: time(-44)),
            TurboRequest(id: 7, digest: "demo-hidden", title: "Requested a tool", reason: secret,
                         detail: secret, hidden: true, askedAt: time(-43))
        ]
        history = [
            TurboStep(id: 4, summary: "Ran npm test", scopeLabel: "Run tests and builds", outcome: "auto", at: time(-60)),
            TurboStep(id: 3, summary: "Edited src/checkout.ts", scopeLabel: "Edit files", outcome: "auto", at: time(-120)),
            TurboStep(id: 2, summary: "Run the checkout preview", outcome: "allowed", by: "Alex", at: time(-180)),
            TurboStep(id: 1, summary: "Read src/checkout.ts", scopeLabel: "Read files", outcome: "auto", at: time(-86400))
        ]
    }

    var rails: DirectChatGuardrails {
        DirectChatGuardrails(state: paused ? "paused" : "on", governed: true,
                             scopes: [.init(id: "read", label: "Read files"), .init(id: "edit", label: "Edit files"),
                                      .init(id: "checks", label: "Run tests and builds"), .init(id: "git", label: "Local git")],
                             line: paused ? "Turbo mode paused" : "Turbo mode on", canPause: !paused, canResume: paused,
                             autoCount: history.filter { $0.outcome == "auto" }.count, pending: pending,
                             releases: .init(enabled: true, canChange: false, active: !paused))
    }

    var needs: [NeedRow] {
        let link = "/direct-chats/" + Self.thread
        return pending.map {
            NeedRow(id: "turbo:\($0.id)", title: "Allow this step?", href: link, project: Self.project,
                    age: "Just now", at: $0.askedAt, state: .needs, ask: .answer, group: .decide,
                    line: "Claude Direct Chat", action: NeedAction(label: "Open chat", href: link))
        }
    }

    mutating func apply(_ action: TurboAction, now: Date = Date()) throws {
        guard action.matches(rails) else {
            throw CompanionRPCError(code: "refused", message: "This step changed. Open the latest request.")
        }
        switch action {
        case .pause: paused = true
        case .resume: paused = false
        case .answer(let request, let decision):
            pending.removeFirst()
            history.insert(TurboStep(id: request.id, summary: request.title, outcome: decision == .allow ? "allowed" : "denied",
                                     by: "Alex", at: now.ISO8601Format()), at: 0)
        }
    }

    func steps(before: Int?) -> DirectChatStepsResponse {
        let waiting = pending.reversed().map { TurboStep(id: $0.id, summary: $0.title, outcome: "pending", at: $0.askedAt) }
        return DirectChatStepsResponse(steps: (waiting + history).filter { $0.id < (before ?? .max) })
    }
}

extension DemoCompanionSource {
    public func directTurbo(_ id: String, action: TurboAction) async throws {
        try await DemoDirectChatBook.shared.applyTurbo(id, action: action)
    }

    public func directSteps(_ id: String, before: Int?) async throws -> DirectChatStepsResponse {
        guard id == DemoTurbo.thread else { return DirectChatStepsResponse() }
        return await DemoDirectChatBook.shared.turbo.steps(before: before)
    }
}
