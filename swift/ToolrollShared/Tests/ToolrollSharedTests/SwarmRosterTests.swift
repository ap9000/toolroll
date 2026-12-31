import XCTest
@testable import ToolrollSharedUI

final class SwarmRosterTests: XCTestCase {
    func testDefaultRosterProducesNoDirectiveAndShowsDefaultChip() {
        let roster = SwarmRoster()
        XCTAssertFalse(roster.isCustomized)
        XCTAssertNil(roster.promptDirective())
        XCTAssertEqual(
            roster.chipTitle(defaultLead: "Claude Opus", defaultWorker: "GPT-6.3-Astra", defaultReviewer: "Gemini Neon"),
            "3× GPT-6.3-Astra · Claude Opus"
        )
    }

    func testMultiModelRosterWithTenDeepSeekWorkersBuildsDirectiveAndChip() {
        let opus = SwarmModelChoice(provider: "claude", providerLabel: "Claude", model: "claude-opus-5-6", title: "Claude Opus 5.6")
        let deepseek = SwarmModelChoice(
            provider: "opencode",
            providerLabel: "OpenCode",
            model: "openrouter/deepseek/deepseek-v4.1-flash",
            title: "openrouter/deepseek/deepseek-v4.1-flash"
        )
        let astra = SwarmModelChoice(provider: "codex", providerLabel: "Codex", model: "gpt-6.3-astra", title: "GPT-6.3-Astra")

        let roster = SwarmRoster(coordinator: opus, workers: deepseek, workerCount: 10, reviewer: astra)
        XCTAssertTrue(roster.isCustomized)
        XCTAssertEqual(
            roster.chipTitle(defaultLead: nil, defaultWorker: nil, defaultReviewer: nil),
            "10× deepseek-v4.1-flash · Claude Opus 5.6"
        )
        XCTAssertEqual(roster.distinctProviders(defaultLead: nil, defaultWorker: nil, defaultReviewer: nil), ["claude", "opencode", "codex"])
        XCTAssertEqual(
            roster.promptDirective(),
            "[Swarm roster — Lead/Coordinator: claude/claude-opus-5-6; Workers: 10x opencode/openrouter/deepseek/deepseek-v4.1-flash; Reviewer: codex/gpt-6.3-astra]"
        )
    }
}
