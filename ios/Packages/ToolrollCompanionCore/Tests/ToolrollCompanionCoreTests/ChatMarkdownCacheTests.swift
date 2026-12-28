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

@Test("Clearing and evicting the Markdown cache deallocates every linked-list node without retain cycles (M4)")
func clearAndEvictionDeallocateNodesWithoutLeaks() async {
    let cache = ChatMarkdownCache(capacity: 20)
    for i in 1...25 {
        _ = await cache.parseAndCache(messageId: "m\(i)", text: "Message **\(i)** with `code`")
    }
    #expect(cache.count == 20)
    #expect(cache.liveNodeCount == 20)

    cache.removeAll(messageIdPrefix: "m2")
    #expect(cache.liveNodeCount == cache.count)
    #expect(cache.count < 20)

    cache.clear()
    #expect(cache.count == 0)
    #expect(cache.liveNodeCount == 0)
}

@Test("In-flight Markdown deduplication verifies source text equality so colliding keys never share parses (L2)")
func inFlightDeduplicationVerifiesSourceTextOnHashCollision() async {
    let cache = ChatMarkdownCache(capacity: 16)
    let collidingKey = ChatMarkdownCache.Key(messageId: "lead:m42", textHash: 0xDEAD_BEEF_CAFE_BABE)
    let textA = "# Alpha\nFirst **body** with `alpha()`\n```swift\nlet a = 1\n```"
    let textB = "# Beta\nSecond *different* body\n```python\nb = 2\n```"

    async let parsedA = cache.parseAndCache(key: collidingKey, text: textA)
    async let parsedB = cache.parseAndCache(key: collidingKey, text: textB)
    let (blocksA, blocksB) = await (parsedA, parsedB)

    #expect(blocksA == ChatMarkdownCache.parseBlocks(textA))
    #expect(blocksB == ChatMarkdownCache.parseBlocks(textB))
    #expect(blocksA != blocksB)
}

@Test("ChatScrollFollowState preserves bottom intent across large streaming/Markdown growth and disengages on iOS 17 upward scroll (M6)")
func scrollFollowStatePreservesBottomIntentOnGrowthAndDisengagesOnScrollUp() {
    var follow = ChatScrollFollowState()

    // 1. Initial layout at bottom (content 2000, viewport 600, offset 1400).
    #expect(follow.observe(ChatScrollMetrics(contentOffsetY: 1400, contentHeight: 2000, viewportHeight: 600), userScrolling: false) == .none)
    #expect(follow.followingBottom == true)

    // 2. Rubber-band bounce past bottom (offset 1430) then settling back to 1400 keeps followingBottom true.
    #expect(follow.observe(ChatScrollMetrics(contentOffsetY: 1430, contentHeight: 2000, viewportHeight: 600), userScrolling: false) == .none)
    #expect(follow.observe(ChatScrollMetrics(contentOffsetY: 1400, contentHeight: 2000, viewportHeight: 600), userScrolling: false) == .none)
    #expect(follow.followingBottom == true)

    // 3. Large streaming chunk (+200 pt, exceeding 80 pt threshold) preserves bottom intent and requests catch-up.
    #expect(follow.observe(ChatScrollMetrics(contentOffsetY: 1400, contentHeight: 2200, viewportHeight: 600), userScrolling: false) == .catchUp)
    #expect(follow.followingBottom == true)
    #expect(follow.noteReplyUpdate(userScrolling: false) == true)
    // Scroll catches up to new bottom (offset 1600).
    #expect(follow.observe(ChatScrollMetrics(contentOffsetY: 1600, contentHeight: 2200, viewportHeight: 600), userScrolling: false) == .none)

    // 4. Asynchronous Markdown expansion (+140 pt after streaming ends) also preserves intent and catches up.
    #expect(follow.observe(ChatScrollMetrics(contentOffsetY: 1600, contentHeight: 2340, viewportHeight: 600), userScrolling: false) == .catchUp)
    #expect(follow.followingBottom == true)
    #expect(follow.observe(ChatScrollMetrics(contentOffsetY: 1740, contentHeight: 2340, viewportHeight: 600), userScrolling: false) == .none)

    #expect(follow.needsEndAnchor(from: 600, to: 300))
    #expect(!follow.needsEndAnchor(from: 300, to: 300))
    #expect(!follow.needsEndAnchor(from: 300, to: 600))
    // 5. A fractional keyboard resize rounds to a one-point step as the offset settles.
    #expect(follow.observe(ChatScrollMetrics(contentOffsetY: 1740, contentHeight: 2340, viewportHeight: 480), userScrolling: false) == .none)
    #expect(follow.observe(ChatScrollMetrics(contentOffsetY: 1736, contentHeight: 2340, viewportHeight: 479), userScrolling: false) == .none)
    #expect(!follow.showsJumpButton)
    #expect(follow.observe(ChatScrollMetrics(contentOffsetY: 1740, contentHeight: 2340, viewportHeight: 300), userScrolling: false) == .none)
    #expect(follow.followingBottom == true)
    #expect(follow.observe(ChatScrollMetrics(contentOffsetY: 1740, contentHeight: 2340, viewportHeight: 600), userScrolling: false) == .none)

    // 6. iOS 17 fallback (userScrolling always false): slow upward drag in 2 pt steps past 80 pt disengages follow!
    var offset: Double = 1740
    for _ in 0..<50 {
        offset -= 2
        _ = follow.observe(ChatScrollMetrics(contentOffsetY: offset, contentHeight: 2340, viewportHeight: 600), userScrolling: false)
    }
    #expect(follow.followingBottom == false)
    #expect(!follow.needsEndAnchor(from: 600, to: 300))
    // Subsequent streaming growth must NOT pull the user back down; instead it marks newReply.
    #expect(follow.observe(ChatScrollMetrics(contentOffsetY: offset, contentHeight: 2500, viewportHeight: 600), userScrolling: false) == .none)
    #expect(follow.noteReplyUpdate(userScrolling: false) == false)
    #expect(follow.followingBottom == false)
    #expect(follow.newReply == true)

    // 7. Jump to latest keeps followingBottom true across intermediate downward frames until reaching bottom.
    follow.jumpToBottom()
    #expect(follow.followingBottom == true)
    #expect(follow.newReply == false)
    #expect(follow.observe(ChatScrollMetrics(contentOffsetY: 1720, contentHeight: 2500, viewportHeight: 600), userScrolling: false) == .none)
    #expect(follow.followingBottom == true)
    #expect(follow.observe(ChatScrollMetrics(contentOffsetY: 1900, contentHeight: 2500, viewportHeight: 600), userScrolling: false) == .none)
    #expect(follow.followingBottom == true)

    // 8. iOS 18+ interactive drag away from bottom immediately disengages follow.
    #expect(follow.observe(ChatScrollMetrics(contentOffsetY: 1750, contentHeight: 2500, viewportHeight: 600), userScrolling: true) == .none)
    #expect(follow.followingBottom == false)
    // Dragging back near bottom re-engages follow.
    #expect(follow.observe(ChatScrollMetrics(contentOffsetY: 1850, contentHeight: 2500, viewportHeight: 600), userScrolling: true) == .none)
    #expect(follow.followingBottom == true)
    #expect(follow.newReply == false)
}

@Test("Streaming updates never interrupt an upward drag even before crossing 80 points (M6)")
func streamingUpdateDoesNotInterruptUpwardDragBefore80Points() {
    // Case A: iOS 17 fallback (userScrolling always false) — user drags up 20 pt while streaming tokens arrive.
    var follow17 = ChatScrollFollowState()
    #expect(follow17.observe(ChatScrollMetrics(contentOffsetY: 1400, contentHeight: 2000, viewportHeight: 600), userScrolling: false) == .none)
    #expect(follow17.followingBottom == true)

    // User begins dragging up by 10 pt (gap = 10 pt, well below 80 pt!).
    #expect(follow17.observe(ChatScrollMetrics(contentOffsetY: 1390, contentHeight: 2000, viewportHeight: 600), userScrolling: false) == .none)
    #expect(follow17.followingBottom == false)

    // Streaming update arrives right away (+24 pt, total gap = 34 pt, still < 80 pt!) -> MUST NOT catch up or re-engage!
    #expect(follow17.observe(ChatScrollMetrics(contentOffsetY: 1390, contentHeight: 2024, viewportHeight: 600), userScrolling: false) == .none)
    #expect(follow17.followingBottom == false)
    #expect(follow17.noteReplyUpdate(userScrolling: false) == false)
    #expect(follow17.newReply == true)

    // Slow 2 pt/step upward drag with interleaved streaming updates stays disengaged throughout.
    var follow17Slow = ChatScrollFollowState()
    #expect(follow17Slow.observe(ChatScrollMetrics(contentOffsetY: 1400, contentHeight: 2000, viewportHeight: 600), userScrolling: false) == .none)
    var y: Double = 1400
    var h: Double = 2000
    for step in 1...6 {
        y -= 2
        let action = follow17Slow.observe(ChatScrollMetrics(contentOffsetY: y, contentHeight: h, viewportHeight: 600), userScrolling: false)
        #expect(action == .none)
        if step >= 3 {
            // Once 6 pt above pinned bottom, streaming growth must NOT yank back down!
            h += 18
            #expect(follow17Slow.observe(ChatScrollMetrics(contentOffsetY: y, contentHeight: h, viewportHeight: 600), userScrolling: false) == .none)
            #expect(follow17Slow.followingBottom == false)
            #expect(follow17Slow.noteReplyUpdate(userScrolling: false) == false)
        }
    }

    // Case B: iOS 18+ interactive upward drag inside 80 pt, followed by lifting finger and a streaming chunk.
    var follow18 = ChatScrollFollowState()
    #expect(follow18.observe(ChatScrollMetrics(contentOffsetY: 1400, contentHeight: 2000, viewportHeight: 600), userScrolling: false) == .none)
    #expect(follow18.observe(ChatScrollMetrics(contentOffsetY: 1370, contentHeight: 2000, viewportHeight: 600), userScrolling: true) == .none)
    #expect(follow18.followingBottom == false)
    // User lifts finger at gap = 30 pt (< 80 pt); streaming token grows content to gap = 55 pt (< 80 pt).
    #expect(follow18.observe(ChatScrollMetrics(contentOffsetY: 1370, contentHeight: 2025, viewportHeight: 600), userScrolling: false) == .none)
    #expect(follow18.followingBottom == false)
    #expect(follow18.noteReplyUpdate(userScrolling: false) == false)
    #expect(follow18.newReply == true)

    // Scrolling back down to the bottom cleanly re-engages bottom following.
    #expect(follow18.observe(ChatScrollMetrics(contentOffsetY: 1425, contentHeight: 2025, viewportHeight: 600), userScrolling: true) == .none)
    #expect(follow18.followingBottom == true)
    #expect(follow18.newReply == false)
}

@Test("A row opened at the end grows in place instead of pulling the conversation to its new end")
func openedRowDoesNotFollow() {
    var follow = ChatScrollFollowState()
    _ = follow.observe(ChatScrollMetrics(contentOffsetY: 1400, contentHeight: 2000, viewportHeight: 600), userScrolling: false)
    // It fits in the room left under the answer: still at the end, still following.
    let fits = follow.observe(ChatScrollMetrics(contentOffsetY: 1400, contentHeight: 2002, viewportHeight: 600), userScrolling: false, rowOpened: true)
    #expect(fits == .none)
    #expect(follow.followingBottom)
    let taller = follow.observe(ChatScrollMetrics(contentOffsetY: 1400, contentHeight: 2120, viewportHeight: 600), userScrolling: false, rowOpened: true)
    #expect(taller == .none)
    #expect(!follow.followingBottom)
    let scrolls = follow.noteReplyUpdate(userScrolling: false)
    #expect(!scrolls)
}

@Test("Sending closes the keyboard: the offset drops by what the view gains, and the answer is still followed")
func closingKeyboardIsNotScrollingUp() {
    var follow = ChatScrollFollowState()
    _ = follow.observe(ChatScrollMetrics(contentOffsetY: 1324, contentHeight: 1687, viewportHeight: 363), userScrolling: false)
    let grown = follow.observe(ChatScrollMetrics(contentOffsetY: 1072, contentHeight: 2198, viewportHeight: 615), userScrolling: false)
    #expect(grown == .catchUp)
    let settled = follow.observe(ChatScrollMetrics(contentOffsetY: 1072, contentHeight: 1939, viewportHeight: 615), userScrolling: false)
    #expect(settled == .catchUp)
    #expect(follow.followingBottom)
    // A real scroll up is still one.
    _ = follow.observe(ChatScrollMetrics(contentOffsetY: 900, contentHeight: 1939, viewportHeight: 615), userScrolling: false)
    #expect(!follow.followingBottom)
}

@Test("The drawer can resize before the offset catches up, without leaving the end or moving a reader")
func drawerKeepsChatPosition() {
    func metrics(_ offset: Double, _ viewport: Double) -> ChatScrollMetrics {
        ChatScrollMetrics(contentOffsetY: offset, contentHeight: 2000, viewportHeight: viewport)
    }
    var follow = ChatScrollFollowState()
    for frame in [metrics(1400, 600), metrics(1400, 410), metrics(1450, 410), metrics(1451, 410),
                  metrics(1590, 410), metrics(1640, 360), metrics(1590, 410), metrics(1400, 600)] {
        _ = follow.observe(frame, userScrolling: false)
        #expect(follow.followingBottom && !follow.showsJumpButton)
    }

    var cancelled = follow
    _ = cancelled.observe(metrics(1400, 600), userScrolling: true)
    let duringDrag = cancelled.noteReplyUpdate(userScrolling: true)
    #expect(!duringDrag)
    let afterCancellation = cancelled.noteReplyUpdate(userScrolling: false)
    #expect(afterCancellation && cancelled.followingBottom)

    var interrupted = follow
    for _ in 0..<2 {
        _ = interrupted.observe(metrics(1200, 410), userScrolling: false, anchoringShelf: true)
    }
    #expect(!interrupted.followingBottom && interrupted.showsJumpButton)
    let followedReply = interrupted.noteReplyUpdate(userScrolling: false)
    #expect(!followedReply)

    _ = follow.observe(metrics(1405, 595), userScrolling: false, anchoringShelf: true)
    var dragging = follow
    let replay = follow.observe(metrics(1400, 595), userScrolling: false, anchoringShelf: true)
    #expect(replay == .resize && follow.followingBottom && !follow.showsJumpButton)
    _ = dragging.observe(metrics(1400, 595), userScrolling: true, anchoringShelf: true)
    #expect(!dragging.followingBottom)
    let replyAfterDrag = dragging.noteReplyUpdate(userScrolling: false)
    #expect(!replyAfterDrag && !dragging.followingBottom)

    _ = follow.observe(metrics(1390, 410), userScrolling: true, anchoringShelf: true)
    #expect(!follow.followingBottom)
    _ = follow.observe(metrics(900, 410), userScrolling: true)
    for height in [360.0, 410, 600] {
        let action = follow.observe(metrics(900, height), userScrolling: false)
        #expect(action == .none && !follow.followingBottom && follow.showsJumpButton)
    }
}

@Test("Sending never scrolls away when reading earlier messages, and only follows when already at the end")
func noteUserSendRespectsReadingPosition() {
    var follow = ChatScrollFollowState()
    _ = follow.observe(ChatScrollMetrics(contentOffsetY: 1400, contentHeight: 2000, viewportHeight: 600), userScrolling: false)
    #expect(follow.followingBottom)
    #expect(follow.noteUserSend() == true)
    #expect(follow.followingBottom)

    // Scroll up to read earlier messages: sending must NOT jump back to the end.
    _ = follow.observe(ChatScrollMetrics(contentOffsetY: 900, contentHeight: 2000, viewportHeight: 600), userScrolling: true)
    #expect(!follow.followingBottom)
    #expect(follow.showsJumpButton)
    #expect(follow.noteUserSend() == false)
    #expect(!follow.followingBottom)
    #expect(follow.showsJumpButton)
}

@Test("A message sent a nudge above the end comes into view, with or without the keyboard; one sent from further up doesn't move you")
func sendingFromJustAboveTheEnd() {
    func nudged(to offset: Double) -> ChatScrollFollowState {
        var follow = ChatScrollFollowState()
        _ = follow.observe(ChatScrollMetrics(contentOffsetY: 1400, contentHeight: 2000, viewportHeight: 600), userScrolling: false)
        _ = follow.observe(ChatScrollMetrics(contentOffsetY: offset, contentHeight: 2000, viewportHeight: 600), userScrolling: true)
        return follow
    }

    // 12 pt up: too little for the arrow, so there would be nothing to tap.
    var near = nudged(to: 1388)
    #expect(!near.followingBottom && !near.showsJumpButton)
    #expect(near.noteUserSend() == true)
    #expect(near.followingBottom)

    // The keyboard covers 252 pt more. The person hasn't moved.
    var typing = nudged(to: 1388)
    _ = typing.observe(ChatScrollMetrics(contentOffsetY: 1388, contentHeight: 2000, viewportHeight: 348), userScrolling: false)
    #expect(typing.noteUserSend() == true)

    // 40 pt up, the arrow shows: they stay, also while typing and once the keyboard has gone.
    var up = nudged(to: 1360)
    #expect(up.showsJumpButton)
    #expect(up.noteUserSend() == false)
    _ = up.observe(ChatScrollMetrics(contentOffsetY: 1360, contentHeight: 2000, viewportHeight: 348), userScrolling: false)
    #expect(up.noteUserSend() == false)
    _ = up.observe(ChatScrollMetrics(contentOffsetY: 1360, contentHeight: 2000, viewportHeight: 600), userScrolling: false)
    #expect(up.showsJumpButton)
    #expect(up.noteUserSend() == false)

    // Under a question just asked, the room for its answer shrinks with the view: 200 pt up is still 200 pt up.
    var room = nudged(to: 1200)
    _ = room.observe(ChatScrollMetrics(contentOffsetY: 1200, contentHeight: 2000, viewportHeight: 348), userScrolling: false)
    _ = room.observe(ChatScrollMetrics(contentOffsetY: 1200, contentHeight: 1748, viewportHeight: 348), userScrolling: false)
    #expect(room.noteUserSend() == false)

    // An answer grew below a nudge: the end is out of sight, and the arrow is there.
    var grown = nudged(to: 1388)
    _ = grown.observe(ChatScrollMetrics(contentOffsetY: 1388, contentHeight: 2200, viewportHeight: 600), userScrolling: false)
    #expect(grown.showsJumpButton)
    #expect(grown.noteUserSend() == false)
}

@Test("Jump button shows only when the end is genuinely off screen and never oscillates with a bottom inset")
func jumpButtonShowsOnlyWhenEndOffScreen() {
    var follow = ChatScrollFollowState()

    // Short transcript that fits on screen: end is visible -> button hidden.
    _ = follow.observe(ChatScrollMetrics(contentOffsetY: 0, contentHeight: 400, viewportHeight: 600), userScrolling: false)
    #expect(!follow.showsJumpButton)

    // Tall transcript at the bottom: end is visible -> button hidden.
    _ = follow.observe(ChatScrollMetrics(contentOffsetY: 1400, contentHeight: 2000, viewportHeight: 600), userScrolling: false)
    #expect(!follow.showsJumpButton)

    // Slight upward drag (12 pt): stops following, but end is still on screen (<= 24 pt) -> button still hidden.
    _ = follow.observe(ChatScrollMetrics(contentOffsetY: 1388, contentHeight: 2000, viewportHeight: 600), userScrolling: true)
    #expect(!follow.followingBottom)
    #expect(!follow.showsJumpButton)

    // Scroll further up (40 pt off screen > 24 pt) -> button appears.
    _ = follow.observe(ChatScrollMetrics(contentOffsetY: 1360, contentHeight: 2000, viewportHeight: 600), userScrolling: true)
    #expect(!follow.followingBottom)
    #expect(follow.showsJumpButton)

    // Bottom inset shrinks viewport by 56 pt (600 -> 544) when the button appears: stays visible, no oscillation.
    _ = follow.observe(ChatScrollMetrics(contentOffsetY: 1360, contentHeight: 2000, viewportHeight: 544), userScrolling: false)
    #expect(!follow.followingBottom)
    #expect(follow.showsJumpButton)

    // New reply arrives while reading: marks newReply.
    #expect(follow.noteReplyUpdate(userScrolling: false) == false)
    #expect(follow.newReply)
    #expect(follow.showsJumpButton)

    // Tapping jump button clears both button and newReply.
    follow.jumpToBottom()
    #expect(follow.followingBottom)
    #expect(!follow.newReply)
    #expect(!follow.showsJumpButton)
}

@Test("A Page heading starts its own paragraph; chat keeps its lines as written")
func pageHeadingSpacing() {
    let source = "Refund the card.\n## Next steps\nCall the bank."
    #expect(ChatMarkdown.blocks(source, page: true) == [.prose("Refund the card.\n\n**Next steps**\nCall the bank.")])
    #expect(ChatMarkdown.blocks(source) == [.prose("Refund the card.\n**Next steps**\nCall the bank.")])
}
