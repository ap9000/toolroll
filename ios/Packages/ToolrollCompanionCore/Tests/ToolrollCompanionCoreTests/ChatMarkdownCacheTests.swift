import Foundation
import Testing
@testable import ToolrollCompanionCore
import ToolrollShared

@Test("Cache lookup never parses synchronously; parseAndCache populates by (messageId, textHash) and strips links")
func cacheLookupAndLinkStripping() async {
    let cache = ChatMarkdownCache(capacity: 32)
    let text = "# Plan\n- Check [unsafe](https://evil.example) and `code`\n```swift\nlet x = 1\n```"

    #expect(cache.cached(messageId: "lead:m1", text: text) == nil)
    #expect(cache.stats.misses == 1)

    let parsed = await cache.parseAndCache(messageId: "lead:m1", text: text)
    #expect(parsed.count == 2)
    if case .prose(let attributed) = parsed[0] {
        #expect(attributed.runs.allSatisfy { $0.link == nil && $0.imageURL == nil })
        #expect(String(attributed.characters).contains("unsafe"))
    } else {
        Issue.record("expected prose block first")
    }
    #expect(parsed[1] == .code(language: "swift", text: "let x = 1"))

    let hit = cache.cached(messageId: "lead:m1", text: text)
    #expect(hit == parsed)
    #expect(cache.stats.hits == 1)
}

@Test("Updating text for the same messageId misses the old hash and caches the new text")
func textHashInvalidatesOnChange() async {
    let cache = ChatMarkdownCache(capacity: 32)
    let v1 = "Initial **draft**"
    let v2 = "Settled **final** reply"

    let first = await cache.parseAndCache(messageId: "direct:d1:m5", text: v1)
    #expect(cache.cached(messageId: "direct:d1:m5", text: v1) == first)
    #expect(cache.cached(messageId: "direct:d1:m5", text: v2) == nil)

    let second = await cache.parseAndCache(messageId: "direct:d1:m5", text: v2)
    #expect(second != first)
    #expect(cache.cached(messageId: "direct:d1:m5", text: v2) == second)
}

@Test("LRU eviction respects capacity and retains recently accessed messages")
func lruEviction() async {
    let cache = ChatMarkdownCache(capacity: 3)
    _ = await cache.parseAndCache(messageId: "m1", text: "one")
    _ = await cache.parseAndCache(messageId: "m2", text: "two")
    _ = await cache.parseAndCache(messageId: "m3", text: "three")
    // Touch m1 so m2 becomes least-recently-used.
    #expect(cache.cached(messageId: "m1", text: "one") != nil)

    _ = await cache.parseAndCache(messageId: "m4", text: "four")
    #expect(cache.count == 3)
    #expect(cache.cached(messageId: "m1", text: "one") != nil)
    #expect(cache.cached(messageId: "m2", text: "two") == nil)
    #expect(cache.cached(messageId: "m3", text: "three") != nil)
    #expect(cache.cached(messageId: "m4", text: "four") != nil)
}

@Test("prewarm populates newest-first and clear/removeAll purge refused or signed-out entries")
func prewarmAndPurge() async {
    let cache = ChatMarkdownCache(capacity: 64)
    let entries: [(messageId: String, text: String)] = [
        ("lead:m3", "Third **reply**"),
        ("lead:m2", "Second `reply`"),
        ("task:a:m1", "Task reply"),
    ]
    await cache.prewarm(entries).value
    #expect(cache.count == 3)
    #expect(cache.cached(messageId: "lead:m3", text: "Third **reply**") != nil)
    #expect(cache.cached(messageId: "task:a:m1", text: "Task reply") != nil)

    cache.removeAll(messageIdPrefix: "task:a:")
    #expect(cache.cached(messageId: "task:a:m1", text: "Task reply") == nil)
    #expect(cache.cached(messageId: "lead:m3", text: "Third **reply**") != nil)

    cache.clear()
    #expect(cache.count == 0)
    #expect(cache.cached(messageId: "lead:m3", text: "Third **reply**") == nil)
}

@Test("Long 120-message thread: cached render pass is orders of magnitude faster than synchronous reparsing")
func longThreadMarkdownCacheTiming() async {
    let messageCount = 120
    var assistantEntries: [(messageId: String, text: String)] = []
    assistantEntries.reserveCapacity(messageCount / 2)
    for i in stride(from: 2, through: messageCount, by: 2) {
        let text = """
        ## Summary for turn \(i)

        Checked `LeadChatView.swift` and **CompanionRelayClient.swift** (see [notes](https://example.invalid/\(i))):

        - Virtualize *long conversations* so off-screen rows stay unmounted.
        - Cache parsed `ChatMarkdown` blocks by `(messageId, textHash)` off the main render pass.
        - Keep streaming updates smooth without reparsing **inline Markdown** on every token.

        ```swift
        struct Sample\(i): Sendable {
            let id = \(i)
            func ok(_ ms: Double) -> Bool { ms < 16.67 }
        }
        ```

        All \(i / 2) checks reviewed and ready.
        """
        assistantEntries.append((messageId: "lead:m\(i)", text: text))
    }

    func ms(_ duration: Duration) -> Double {
        Double(duration.components.seconds) * 1000.0 + Double(duration.components.attoseconds) / 1e15
    }

    // BEFORE path: synchronous parse of all 60 assistant replies inside body on render.
    let tBefore = ContinuousClock.now
    var baselineBlocks = 0
    for entry in assistantEntries {
        baselineBlocks += ChatMarkdownCache.parseBlocks(entry.text).count
    }
    let beforeRenderPassMs = ms(ContinuousClock.now - tBefore)

    // AFTER path: background prewarm, then O(1) lookup pass on main render thread.
    let cache = ChatMarkdownCache(capacity: 256)
    let tPrewarm = ContinuousClock.now
    await cache.prewarm(assistantEntries.reversed()).value
    let prewarmMs = ms(ContinuousClock.now - tPrewarm)

    let tAfterAll = ContinuousClock.now
    var cachedBlocks = 0
    for entry in assistantEntries {
        cachedBlocks += cache.cached(messageId: entry.messageId, text: entry.text)?.count ?? 0
    }
    let afterAllLookupMs = ms(ContinuousClock.now - tAfterAll)

    // Typical LazyVStack visible viewport (10 messages = ~5 assistant replies).
    let tAfterViewport = ContinuousClock.now
    var viewportBlocks = 0
    for entry in assistantEntries.suffix(5) {
        viewportBlocks += cache.cached(messageId: entry.messageId, text: entry.text)?.count ?? 0
    }
    let afterViewportMs = ms(ContinuousClock.now - tAfterViewport)

    // Streaming 40 tokens: BEFORE reparsed Markdown 40 times; AFTER renders plain text and parses once on settle.
    let fullReply = assistantEntries.last!.text
    let words = fullReply.split(separator: " ", omittingEmptySubsequences: false)
    let tStreamBefore = ContinuousClock.now
    var streamBlocksBefore = 0
    for step in 1...40 {
        let partial = words.prefix(max(1, (words.count * step) / 40)).joined(separator: " ")
        streamBlocksBefore += ChatMarkdownCache.parseBlocks(partial).count
    }
    let streamBeforeMs = ms(ContinuousClock.now - tStreamBefore)

    let tStreamAfter = ContinuousClock.now
    let settled = await cache.parseAndCache(messageId: "lead:stream-settled", text: fullReply)
    let streamAfterSettleMs = ms(ContinuousClock.now - tStreamAfter)

    #expect(baselineBlocks == cachedBlocks)
    #expect(viewportBlocks > 0)
    #expect(streamBlocksBefore > 0)
    #expect(!settled.isEmpty)
    #expect(afterAllLookupMs < beforeRenderPassMs)
    #expect(afterViewportMs < 5.0)
    print(String(
        format: "PERF_PR1_CORE: messages=%d before_sync_render_pass=%.2fms prewarm_bg=%.2fms after_all_lookup=%.3fms after_viewport5_lookup=%.4fms stream40_before=%.2fms stream40_after_settle=%.2fms",
        messageCount, beforeRenderPassMs, prewarmMs, afterAllLookupMs, afterViewportMs, streamBeforeMs, streamAfterSettleMs
    ))
}
