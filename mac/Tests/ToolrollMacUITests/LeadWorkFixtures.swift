import Foundation
import ToolrollCore
@testable import ToolrollApp

@MainActor
enum LeadWorkFixtures {
    static let question = LeadMessage(id: 10, role: "operator", text: "What needs me before the release?", at: "2026-12-19T11:24:00.000Z")
    static let checks: [LeadWorkPart] = [
        .say(id: "s1", text: "I'll check what's waiting on you, then the release itself."),
        .work(id: "w1", summary: "Read 3 tasks, checked the queue", calls: [
            LeadWorkCall(id: "c1", label: "Read “Fix checkout totals”", found: "waiting for your approval", state: "succeeded"),
            LeadWorkCall(id: "c2", label: "Read “Retry failed payments”", found: "building", state: "succeeded"),
            LeadWorkCall(id: "c3", label: "Read “Update the receipt email”", found: "finished", state: "succeeded"),
            LeadWorkCall(id: "c4", label: "Checked the queue", state: "succeeded"),
            LeadWorkCall(id: "c5", label: "Had trouble reading “Old import job”", state: "failed", reason: "That task isn't available in your projects."),
        ]),
    ]
    static let answer = LeadMessage(
        id: 11, role: "assistant",
        text: "**Fix checkout totals** is the only thing waiting on you. It changes how tax is rounded, so it needs your approval before it builds.\n\nRetry failed payments is still building, and the receipt email is finished. Nothing else blocks the release.",
        at: "2026-12-19T11:24:14.000Z", work: LeadWork(v: 1, ms: 14_200, parts: checks + [
            .say(id: "s2", text: "One task needs a closer look."),
            .work(id: "w3", summary: "Read “Fix checkout totals”", calls: [LeadWorkCall(id: "c6", label: "Read “Fix checkout totals”", state: "succeeded")]),
        ])
    )
    static let routine = LeadMessage(
        id: 12, role: "assistant", text: "**Update the receipt email** finished and is ready to open.", at: "2026-12-19T11:31:00.000Z",
        work: LeadWork(v: 1, ms: 0, fold: "“Update the receipt email” finished"), automatic: true, updateTitle: "Automatic update"
    )
    static let update = LeadMessage(
        id: 13, role: "assistant", text: "**Retry failed payments** needs an answer: should a card be retried after a refund?", at: "2026-12-19T11:40:00.000Z",
        work: LeadWork(v: 1, ms: 3_000, parts: [.work(id: "w1", summary: "Read “Retry failed payments”", calls: [LeadWorkCall(id: "c1", label: "Read “Retry failed payments”", state: "succeeded")])]),
        automatic: true, updateTitle: "Task update"
    )

    static func turn(now: String?, parts: [LeadWorkPart] = checks, text: String = "", seconds: Double = 14) -> LiveLeadTurn {
        LiveLeadTurn(room: "chat", turnId: 4, startedAt: (Date().timeIntervalSince1970 - seconds) * 1000, text: text, work: LeadWorkNow(parts: parts, now: now))
    }

    static func open(_ store: WorkbenchStore, _ messages: [LeadMessage], live: LiveLeadTurn? = nil, queued: [LeadQueuedMessage] = []) {
        store.openLeadCanvas()
        store.leadChat = LeadChatResponse(busy: live != nil, queued: queued, messages: messages, session: 7)
        store.liveLeadTurn = live
    }
}
