import AppKit
import SwiftUI
import Testing
import ToolrollCore
import ToolrollSharedUI
@testable import ToolrollApp

@MainActor
@Test("A sent question stands at the top, its answer grows under it, and scrolling up stops the thread following",
      .enabled(if: ProcessInfo.processInfo.environment["TOOLROLL_WINDOW_OUT"] != nil))
func leadTranscriptScroll() async throws {
    let out = try #require(ProcessInfo.processInfo.environment["TOOLROLL_WINDOW_OUT"])
    let size = NSSize(width: 820, height: 600)
    let store = WorkbenchStore(demoMode: true)
    let history = (1...12).map { index in
        LeadMessage(id: index, role: index % 2 == 1 ? "operator" : "assistant", text: String(repeating: "Earlier words in this conversation. ", count: 12), at: "2026-12-19T11:0\(index % 10):00.000Z")
    }
    LeadWorkFixtures.open(store, history)
    let host = NSHostingView(rootView: LeadTranscript(store: store, crew: CrewChatModel(), wide: true).frame(width: size.width, height: size.height).background(ToolrollPalette.ground))
    let window = NSWindow(contentRect: NSRect(origin: .zero, size: size), styleMask: [.borderless], backing: .buffered, defer: false)
    window.isReleasedWhenClosed = false
    window.contentView = host
    window.alphaValue = 0
    window.ignoresMouseEvents = true
    window.orderBack(nil)
    defer { window.orderOut(nil) }

    func scrollView(_ view: NSView) -> NSScrollView? { (view as? NSScrollView) ?? view.subviews.lazy.compactMap(scrollView).first }
    func passes(_ count: Int = 20) async throws {
        for _ in 0..<count {
            host.layoutSubtreeIfNeeded()
            try await Task.sleep(for: .milliseconds(10))
        }
    }
    for _ in 0..<100 where scrollView(host) == nil { try await passes(1) }
    let scroll = try #require(scrollView(host))
    var top: CGFloat { scroll.contentView.bounds.minY }
    var end: CGFloat { max(0, (scroll.documentView?.frame.height ?? 0) - scroll.contentView.bounds.height) }
    func settles(_ what: Comment, _ fact: () -> Bool) async throws {
        for _ in 0..<500 where !fact() { try await passes(1) }
        #expect(fact(), "\(what.rawValue): at \(top) of \(end)")
    }
    func shoot(_ name: String) throws {
        let rep = try windowBitmap(host, sessions: [])
        try #require(rep.representation(using: .png, properties: [:])).write(to: URL(fileURLWithPath: out).appendingPathComponent("\(name).png"))
    }
    func answer(paragraphs: Int) -> LiveLeadTurn {
        LeadWorkFixtures.turn(now: nil, parts: [.say(id: "s1", text: "")], text: (1...paragraphs).map { "Paragraph \($0) of the answer." }.joined(separator: "\n\n"))
    }

    try await settles("opens at its end") { end > 500 && end - top < 150 }
    try shoot("scroll-open")
    let before = end
    store.chats.sendingLeadMessage = LeadMessage(id: 13, role: "operator", text: "What needs me before the release?")
    store.leadTurnStartedAt = Date()
    try await settles("the question gets a screen of its own") { end > before + 300 && abs(top - end) < 2 }
    try shoot("scroll-sent")

    store.leadChat = LeadChatResponse(busy: true, messages: history + [LeadMessage(id: 13, role: "operator", text: "What needs me before the release?", at: "2026-12-19T11:24:00.000Z")], session: 7)
    store.chats.sendingLeadMessage = nil
    let asked = top
    store.liveLeadTurn = answer(paragraphs: 6)
    try await passes()
    #expect(abs(top - asked) < 2, "a short answer grows without moving the question")
    try shoot("scroll-growing")

    store.liveLeadTurn = answer(paragraphs: 40)
    try await settles("a long answer is followed to its end") { end > asked + 300 && abs(top - end) < 2 }

    let reading = end - 250
    scroll.contentView.scroll(to: NSPoint(x: 0, y: reading))
    scroll.reflectScrolledClipView(scroll.contentView)
    try await passes()
    let longer = end
    store.liveLeadTurn = answer(paragraphs: 60)
    try await settles("the answer keeps growing") { end > longer + 200 }
    try await passes()
    #expect(abs(top - reading) < 2, "the reader stays where they scrolled to")
    store.chats.pendingWaitingLeadMessages = [LeadPendingMessage(id: "wait-1", text: "Check releases too")]
    try await passes()
    #expect(abs(top - reading) < 2, "sending while scrolled up never pulls the reader away")
    store.chats.pendingWaitingLeadMessages = []
    try await passes()
    try shoot("scroll-reading")
    scroll.contentView.scroll(to: NSPoint(x: 0, y: end))
    scroll.reflectScrolledClipView(scroll.contentView)
    try await passes()
    store.liveLeadTurn = answer(paragraphs: 80)
    try await settles("back at the end, it follows again") { end > reading + 700 && abs(top - end) < 2 }
}
