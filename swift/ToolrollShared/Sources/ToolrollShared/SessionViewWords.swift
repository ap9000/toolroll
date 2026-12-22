import Foundation

/// Shared plain-English copy and state helpers for Direct Chat's Chat ⇄ Terminal session view
/// (used identically on Mac and iPhone). Never offers a chat-side answer action for terminal prompts.
public enum SessionViewWords {
    public static let answerInTerminalLabel = "Answer in terminal"
    public static let waitingToSwitchLabel = "Waiting for the current reply to finish"
    public static let needsYouLabel = "Needs you"
    public static let defaultUnavailableReason = "Terminal view isn't available for this chat."

    public static func pendingPromptHeadline(kind: String, agentName: String = "Claude") -> String {
        let name = agentName.trimmingCharacters(in: .whitespacesAndNewlines)
        let subject = name.isEmpty ? "Claude" : name
        switch kind.lowercased() {
        case "permission":
            return "\(subject) is asking for permission"
        case "question":
            return "\(subject) is asking a question"
        case "menu":
            return "\(subject) is asking for a choice"
        case "trust":
            return "\(subject) is asking to trust this folder"
        default:
            return "\(subject) needs your answer"
        }
    }

    public static func switchingHeadline(_ reason: String?) -> String {
        let trimmed = reason?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        if trimmed.isEmpty || trimmed.hasPrefix(waitingToSwitchLabel) {
            return waitingToSwitchLabel
        }
        return trimmed
    }
}

public extension SessionViewPendingPrompt {
    /// One plain-English line for the row above Chat's composer.
    func chatHeadline(agentName: String = "Claude") -> String {
        SessionViewWords.pendingPromptHeadline(kind: kind, agentName: agentName)
    }
}

public extension SessionView {
    /// True when this Direct Chat offers a shared Terminal view.
    var offersTerminal: Bool {
        views.contains("terminal")
    }

    /// True while the engine is waiting for a running reply to finish before opening the terminal.
    var isWaitingToSwitch: Bool {
        switchingToTerminal == true
    }

    /// True when the terminal is awaiting a human answer (permission, question, choice, or trust).
    var needsAnswer: Bool {
        pendingPrompt != nil
    }

    /// The live terminal id to attach to when open, else nil.
    var activeTerminalId: String? {
        guard open, let id = terminalId, !id.isEmpty else { return nil }
        return id
    }

    /// Plain-English help text explaining why the Terminal side is disabled, or nil when available.
    var unavailableHelpText: String? {
        guard !offersTerminal else { return nil }
        let trimmed = terminalUnavailableReason?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        return trimmed.isEmpty ? SessionViewWords.defaultUnavailableReason : trimmed
    }

    /// Plain-English status line while waiting to switch to the terminal.
    var switchingHeadline: String {
        SessionViewWords.switchingHeadline(switchingReason)
    }
}
