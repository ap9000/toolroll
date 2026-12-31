import SwiftUI
import Testing
@testable import ToolrollShared
@testable import ToolrollSharedUI

@MainActor struct ShelfRowTests {
    @Test(arguments: [288, 296, 320, 351, 378, 406] as [CGFloat])
    func liveWorkTakesTwoThirdsAndTheModelOne(_ width: CGFloat) throws {
        for size in [DynamicTypeSize.large, .xLarge, .xxxLarge, .accessibility5] {
            let stacked = width <= 320 || size >= .xLarge
            let layout = ShelfRowLayout(stacked: size >= .xLarge)
            let wide = layout.widths(width)
            if stacked {
                #expect(wide.shelf == width && wide.pill == width)
            } else {
                #expect(wide.shelf + layout.gap + wide.pill == width)
                #expect(abs(wide.shelf / wide.pill - 2) < 0.1)
            }
            for (expanded, shown) in [(false, true), (true, true), (false, false)] {
                let row = ShelfRow(expanded: expanded, shown: shown) {
                    Color.primary.frame(minHeight: 44, maxHeight: .infinity)
                } pill: {
                    Color.secondary.frame(minHeight: 62, maxHeight: .infinity)
                }
                .dynamicTypeSize(size).frame(width: width)
                let image = try #require(ImageRenderer(content: row).cgImage)
                let height = expanded || !shown ? 44 : stacked ? 132 : 62
                #expect(image.height == height)
                #expect(image.width == Int(width))
            }
        }
    }

    @Test(arguments: [240, 316, 420, 560, 900] as [CGFloat])
    func thePillsShrinkAndNeverLeaveTheirLine(_ width: CGFloat) {
        let layout = ShelfPillLayout(expanded: false)
        for (shelf, short, ends) in [(205, 165, [200, 93]), (300, 300, [200]), (0, 0, [200, 90]), (60, 60, [40, 40]), (900, 860, [900, 900])] as [(CGFloat, CGFloat, [CGFloat])] {
            let fit = layout.widths(width, shelf: shelf, short: short, ends: ends)
            let count = CGFloat(ends.count + (shelf > 0 ? 1 : 0))
            #expect(fit.shelf + fit.ends.reduce(0, +) + layout.gap * (count - 1) <= width + 0.5)
            #expect(fit.shelf >= min(short, layout.least) - 0.5 && fit.shelf <= shelf)
            #expect(zip(fit.ends, ends).allSatisfy { $0 > 0 && $0 <= $1 })
        }
        #expect(ShelfPillLayout(expanded: true).widths(width, shelf: 300, short: 260, ends: [100]).shelf == width)
    }

    @Test func theProjectGivesWayThenTheTimerAndTheWordsStay() {
        let layout = ShelfPillLayout(expanded: false)
        func fit(_ width: CGFloat) -> (shelf: CGFloat, ends: [CGFloat]) { layout.widths(width, shelf: 205, short: 165, ends: [200, 93]) }
        #expect(fit(600).shelf == 205 && fit(600).ends == [200, 93])
        #expect(fit(440).shelf == 205 && fit(440).ends == [126, 93])
        #expect(fit(392).shelf == 165 && fit(392).ends == [118, 93])
    }

    @Test func theArrowKeysStopAtEitherEnd() {
        let ids = ["a", "b", "c"]
        #expect(ChoiceKey.step(ids, from: nil, by: 1) == "a" && ChoiceKey.step(ids, from: nil, by: -1) == "c")
        #expect(ChoiceKey.step(ids, from: "a", by: 1) == "b" && ChoiceKey.step(ids, from: "c", by: 1) == "c" && ChoiceKey.step(ids, from: "a", by: -1) == "a")
        #expect(ChoiceKey.step(ids, from: "gone", by: 1) == "a" && ChoiceKey.step([], from: nil, by: 1) == nil)
    }

    @Test func leavingTheModelControlCancelsItsLastRead() async throws {
        let cache = LeadSettingsCache<String>()
        let (events, started) = AsyncStream<Void>.makeStream()
        let (values, input) = AsyncStream<String>.makeStream()
        defer { input.finish(); started.finish() }
        let view = Task {
            try await cache.read("one") {
                started.yield()
                for await value in values { return value }
                throw CancellationError()
            }
        }
        for await _ in events { break }
        view.cancel()
        input.yield("old")
        let old = try? await view.value
        #expect(old == nil)
        let fresh = try await cache.read("one") { "new" }
        #expect(fresh == "new")
    }

    @Test(arguments: [("GPT-6.3 Astra", "Astra"), ("Opus 5.6", "Opus"), ("Claude Sonnet 5", "Sonnet"), ("Gemini 3.1 Pro", "Pro"),
                      ("GPT-6.3", "GPT-6.3"), ("Opus 5.6 (1M context)", "Opus"), ("Codex default", "Codex")])
    func aModelsShortName(_ label: String, _ short: String) {
        #expect(LeadModel.short(label) == short)
    }
}
