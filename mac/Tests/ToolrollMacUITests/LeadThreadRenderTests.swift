import AppKit
import SwiftUI
import Testing
import ToolrollCore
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
