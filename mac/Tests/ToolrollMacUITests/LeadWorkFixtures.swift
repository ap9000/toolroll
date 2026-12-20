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
            LeadWorkCall(id: "c5", label: "Had trouble reading a task", state: "failed", reason: "That task isn't available in your projects."),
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
    static let joinedFollowUp = LeadMessage(id: 14, role: "operator", text: "Also check recent GitHub commits for T3 Code and Orca.", at: "2026-12-19T11:42:00.000Z")
    static let joinedAnswer = LeadMessage(
        id: 15, role: "assistant",
        text: "Checked both notes and recent commits. Steer-in-place and keeping stopped work come first.",
        at: "2026-12-19T11:42:22.000Z",
        work: LeadWork(v: 1, ms: 22_000, parts: [
            .say(id: "js1", text: "Checking Toolroll's notes first."),
            .work(id: "jw1", summary: "Read project notes, checked 2 tasks", calls: [
                LeadWorkCall(id: "jc1", label: "Read “standing-orders” notes", found: "found Orca note", state: "succeeded"),
                LeadWorkCall(id: "jc2", label: "Checked open chat tasks", found: "2 tasks", state: "succeeded"),
            ]),
            .message(id: "m14", message: 14, text: "Also check recent GitHub commits for T3 Code and Orca."),
            .say(id: "js2", text: "Got it — checking those GitHub commits now too."),
            .work(id: "jw2", summary: "Searched GitHub commits for T3 Code and Orca, read latest release notes and steering docs", calls: [
                LeadWorkCall(id: "jc3", label: "Searched GitHub commits for T3 Code mid-turn steering and queue design", found: "14 commits", state: "succeeded"),
                LeadWorkCall(id: "jc4", label: "Searched GitHub releases for Orca follow-up routing", found: "latest release", state: "succeeded"),
            ]),
        ])
    )
    static let stoppedAnswer = LeadMessage(
        id: 16, role: "assistant",
        text: "You stopped this answer.",
        at: "2026-12-19T11:44:00.000Z",
        work: LeadWork(v: 1, ms: 9_400, parts: [
            .say(id: "ss1", text: "Looking through recent chat queue work before summarizing."),
            .work(id: "sw1", summary: "Searched past decisions, read “standing-orders”, checked recent tasks", calls: [
                LeadWorkCall(id: "sc1", label: "Searched past decisions for chat follow-ups", found: "2 notes", state: "succeeded"),
                LeadWorkCall(id: "sc2", label: "Read “standing-orders” notes", found: "checked", state: "succeeded"),
            ]),
        ])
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
