import AppKit
import SwiftUI
import Testing
import ToolrollCore
import ToolrollSharedUI
@testable import ToolrollApp

@MainActor
@Test("The lead's reply, a proposal card and a question render offscreen as the thread draws them")
func leadThreadRowsRender() throws {
    let asked = LeadMessage(id: 1, role: "operator", text: "Ask Maya to look up order #1204 and tell me when it ships.", at: "2026-12-13T11:24:00.000Z")
    let reply = LeadMessage(
        id: 2, role: "assistant", text: "Maya will look it up once you confirm.", at: "2026-12-13T11:24:01.000Z",
        activity: "read 0 · proposed 1 · 3 steps · 65% cached",
        cards: [LeadChatCard(id: 7, kind: "action", label: "Ask Maya", state: "confirmed", data: false, lines: ["Maya has it. The answer comes to you when it's done."], dismissable: false,
                             links: [LeadChatLink(label: "Open task", href: "/t/t-1", task: "t-1")])],
        ask: LeadChatAsk(turn: 3, question: "Ship with two failing checks, or wait?", options: ["Ship now", "Wait for green"], open: true, stale: false)
    )
    let pending = LeadMessage(
        id: 3, role: "assistant", text: "Two checks still fail. Ship anyway?", at: "2026-12-13T11:25:10.000Z", activity: "read 2 · proposed 1 · 1 step",
        cards: [LeadChatCard(id: 8, kind: "task", label: "Fix the two failing checks", state: "pending", data: false, lines: ["Fix the two failing checks", "In shop · retries and the CSV test"],
                             primary: LeadCardPrimary(kind: "confirm", label: "File the task"), dismissable: true)]
    )
    let memory = LeadThreadMemory()
    let thread = VStack(alignment: .leading, spacing: 14) {
        LeadMessageRow(message: asked, memory: memory, account: "alex", leadName: "Lead", canTakeBack: true, takeBackSecondsLeft: 42, onTakeBack: {})
        LeadMessageRow(message: reply, memory: memory, account: "alex", leadName: "Lead", askedAt: asked.at)
        LeadMessageRow(message: pending, memory: memory, account: "alex", leadName: "Lead", askedAt: asked.at)
    }
    .padding(20)
    .frame(width: 640)
    .background(ToolrollPalette.ground)
    let renderer = ImageRenderer(content: thread)
    renderer.scale = 2
    let image = try #require(renderer.nsImage)
    let tiff = try #require(image.tiffRepresentation)
    let png = try #require(NSBitmapImageRep(data: tiff)?.representation(using: .png, properties: [:]))
    #expect(png.count > 10_000)
    if let out = ProcessInfo.processInfo.environment["TOOLROLL_RENDER_OUT"] {
        try FileManager.default.createDirectory(atPath: out, withIntermediateDirectories: true)
        try png.write(to: URL(fileURLWithPath: out).appendingPathComponent("mac-lead-thread.png"))
    }
}

@MainActor
@Test("Joined messages, waiting messages, stopped answers with work, and opened long work rows render cleanly")
func leadJoinedWaitingAndStoppedRender() throws {
    let memory = LeadThreadMemory()
    memory.isOpen("15/jw2").wrappedValue = true
    let thread = VStack(alignment: .leading, spacing: 14) {
        LeadMessageRow(message: LeadWorkFixtures.question, memory: memory, answer: "10", leadName: "Lead", wide: true)
        LeadMessageRow(message: LeadWorkFixtures.joinedAnswer, memory: memory, answer: "15", leadName: "Lead", wide: true)
        LeadMessageRow(message: LeadWorkFixtures.stoppedAnswer, memory: memory, answer: "16", leadName: "Lead", wide: true)
        LeadLiveAnswer(
            turn: DemoFixtures.leadChatLiveWaiting.live,
            sentAt: Date().addingTimeInterval(-11),
            answer: "after:20",
            memory: memory,
            wide: true
        )
        LeadOperatorBubble(
            text: "Include recent release notes too.",
            wide: true,
            delivery: LeadDeliveryStatus.of(DemoFixtures.leadChatLiveWaiting.chat.queued.first)
        )
    }
    .padding(20)
    .frame(width: 640)
    .background(ToolrollPalette.ground)
    let renderer = ImageRenderer(content: thread)
    renderer.scale = 2
    let image = try #require(renderer.nsImage)
    let tiff = try #require(image.tiffRepresentation)
    let png = try #require(NSBitmapImageRep(data: tiff)?.representation(using: .png, properties: [:]))
    #expect(png.count > 10_000)
}

@MainActor
@Test("Lead task receipts and shortcuts share the current decision and one ordered list")
func leadNeedsRender() async throws {
    let memory = LeadThreadMemory()
    let store = WorkbenchStore(demoMode: true)
    for (code, path) in [("start-worker", "/settings/computers?task=t-3&section=start"), ("inspect-findings", "/t/t-3#findings")] {
        let card = LeadChatCard(id: 8, kind: "control", label: "Refunds", state: "pending",
                                links: [.init(label: "Old result", href: "/t/t-2?run=5", task: "t-2")],
                                taskHeadline: "Needs you", taskCurrent: "t-3",
                                taskNeed: .init(sentence: "Waiting for review.", action: "Review", destination: code))
        let item = try #require(card.taskMention)
        #expect(WorkbenchStore.leadPage(item) == path)
    }
    let messages = DemoFixtures.leadNeeds
    let question = try #require(messages.first?.cards.first?.taskMention)
    #expect(question.task == DemoFixtures.steps(for: question.task).task.id)
    #expect(question.sentence == DemoFixtures.steps(for: question.task).question?.text)
    let approval = try #require(messages[1].cards.first?.taskMention)
    #expect(DemoFixtures.steps(for: approval.task).cards.contains { $0.needsYou && $0.terms != nil })
    let earlier = LeadChatCard(id: 15, kind: "task", label: "Earlier refund request", state: "confirmed",
                               links: [.init(label: "Open", href: "/t/v2", task: "v2")], taskHeadline: "Needs you",
                               taskCurrent: question.task, taskNeed: messages[0].cards[0].taskNeed)
    let hidden = LeadMessage(id: 15, role: "assistant", text: "Previous update", earlierUpdate: true, cards: [earlier])
    #expect(memory.newestTasks(messages + [hidden]).contains(question.id))
    memory.isOpen("earlier/15").wrappedValue = true
    #expect(!memory.newestTasks(messages + [hidden]).contains(question.id))
    let visible = [LeadMessage(id: 15, role: "assistant", text: "I filed the refund request.", cards: [earlier])] + messages
    let thread = VStack(alignment: .leading, spacing: 14) {
        ForEach(visible) { message in
            LeadMessageRow(message: message, memory: memory, onOpenTask: { item, active in
                Task { await store.openLeadTask(item, active: active) }
            })
        }
    }
    .environment(\.newestLeadTasks, memory.newestTasks(visible))
    .padding(20)
    .frame(width: 640)
    .background(ToolrollPalette.ground)
    let screen = Screen(thread)
    defer { screen.close() }
    for item in [question, approval] {
        let end = ContinuousClock.now + .seconds(10)
        while !screen.press(item.spokenLabel) {
            try #require(ContinuousClock.now < end, "Missing task button for \(item.title)")
            await Task.yield()
        }
        while store.stepCards?.task.id != item.task {
            try #require(ContinuousClock.now < end, "Did not open \(item.title)")
            await Task.yield()
        }
        if item.id == question.id {
            #expect(store.stepCards?.question?.text == question.sentence)
        } else {
            #expect(store.stepCards?.cards.contains { $0.needsYou && $0.terms != nil } == true)
        }
    }
    #expect(!screen.press("Needs you, Earlier refund request"))
    #expect(screen.press("Earlier refund request, Needs you"))
    for mode in [ColorScheme.light, .dark] {
        let renderer = ImageRenderer(content: thread.environment(\.colorScheme, mode))
        renderer.scale = 2
        let image = try #require(renderer.nsImage)
        let tiff = try #require(image.tiffRepresentation)
        let png = try #require(NSBitmapImageRep(data: tiff)?.representation(using: .png, properties: [:]))
        if let out = ProcessInfo.processInfo.environment["TOOLROLL_RENDER_OUT"] {
            try FileManager.default.createDirectory(atPath: out, withIntermediateDirectories: true)
            let name = mode == .dark ? "mac-lead-needs-dark.png" : "mac-lead-needs-light.png"
            try png.write(to: URL(fileURLWithPath: out).appendingPathComponent(name))
        }
    }
}
