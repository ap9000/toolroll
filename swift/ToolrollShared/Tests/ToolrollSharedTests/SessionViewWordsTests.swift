import Foundation
import Testing
@testable import ToolrollShared

@Test("SessionView helpers distinguish chat-only vs dual views and surface the engine reason")
func sessionViewAvailabilityAndReason() {
    let available = SessionView(
        views: ["chat", "terminal"],
        driver: "chat",
        open: false,
        terminalId: nil,
        terminalUnavailableReason: nil
    )
    #expect(available.offersTerminal)
    #expect(available.activeTerminalId == nil)
    #expect(available.unavailableHelpText == nil)
    #expect(!available.needsAnswer)
    #expect(!available.isWaitingToSwitch)

    let chatOnly = SessionView(
        views: ["chat"],
        driver: "chat",
        open: false,
        terminalId: nil,
        terminalUnavailableReason: "Live terminal view isn't available for Codex chats yet."
    )
    #expect(!chatOnly.offersTerminal)
    #expect(chatOnly.unavailableHelpText == "Live terminal view isn't available for Codex chats yet.")

    let fallback = SessionView(views: ["chat"], driver: "chat", open: false)
    #expect(fallback.unavailableHelpText == SessionViewWords.defaultUnavailableReason)
}

@Test("Pending prompts map every kind to plain-English copy for Chat")
func sessionViewPendingPromptCopy() {
    let cases: [(String, String)] = [
        ("permission", "Claude is asking for permission"),
        ("question", "Claude is asking a question"),
        ("menu", "Claude is asking for a choice"),
        ("trust", "Claude is asking to trust this folder"),
        ("other", "Claude needs your answer"),
    ]
    for (kind, expected) in cases {
        let prompt = SessionViewPendingPrompt(kind: kind, answerIn: "terminal", message: "Answer this in the terminal")
        #expect(prompt.chatHeadline() == expected)
    }

    let openWithPrompt = SessionView(
        views: ["chat", "terminal"],
        driver: "terminal",
        open: true,
        terminalId: String(repeating: "a", count: 32),
        pendingPrompt: SessionViewPendingPrompt(kind: "permission", answerIn: "terminal", message: "Answer this in the terminal")
    )
    #expect(openWithPrompt.needsAnswer)
    #expect(openWithPrompt.activeTerminalId == String(repeating: "a", count: 32))
}

@Test("Waiting-to-switch wording stays concise and plain")
func sessionViewSwitchingWords() {
    let waiting = SessionView(
        views: ["chat", "terminal"],
        driver: "chat",
        open: false,
        switchingToTerminal: true,
        switchingReason: "Waiting for the current reply to finish before opening the terminal."
    )
    #expect(waiting.isWaitingToSwitch)
    #expect(waiting.switchingHeadline == "Waiting for the current reply to finish")
    #expect(SessionViewWords.switchingHeadline(nil) == "Waiting for the current reply to finish")
    #expect(SessionViewWords.switchingHeadline("Custom wait reason") == "Custom wait reason")
}
