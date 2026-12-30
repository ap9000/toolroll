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
