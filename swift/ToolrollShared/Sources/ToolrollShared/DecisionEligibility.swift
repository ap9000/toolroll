public enum DecisionEligibility: Equatable, Sendable {
    case direct
    case note
    case authenticate
    case review
    case blocked(code: String, reason: String)

    public enum Selection {
        case primary
        case stepButton
        case alternateSwipe
        case alternative
    }

    public static func evaluate(_ card: DecideCard, choice: DecideChoice, selection: Selection) -> Self {
        let primary = selection == .primary || selection == .stepButton
        let code = choice.blockCode ?? (primary ? card.blockCode : nil)
        let reason = choice.reason ?? card.reason
        if choice.destructive || choice.tone == "danger" || code == "destructive" {
            return .blocked(code: "destructive", reason: choice.reason ?? "Open the card to review this destructive action.")
        }
        if card.alreadyAnswered || code == "already-answered" {
            return .blocked(code: "already-answered", reason: card.reason ?? "This was already answered elsewhere.")
        }
        if card.blockCode == "viewer-only" || code == "viewer-only" {
            return .blocked(code: "viewer-only", reason: reason ?? "Your account can only view this card.")
        }
        if choice.actKind == "open" { return .review }
        if selection != .alternative {
            if card.isPaid { return .blocked(code: "paid", reason: card.reason ?? "Review the cost on the card first.") }
            if card.hasSecurityFinding {
                return .blocked(code: "security-finding", reason: card.reason ?? "Review the security finding on the card first.")
            }
            if card.hasUnansweredRequiredQuestion {
                return .blocked(code: "unanswered-required", reason: card.reason ?? "Answer the required question first.")
            }
        }
        if selection == .stepButton {
            guard card.kind == "step", choice == card.mainChoice, choice.actKind == "allow-step",
                  let request = card.request, !request.digest.isEmpty, choice.digest == request.digest,
                  TurboInput(request) != nil, ["none", "passkey"].contains(choice.opensPrompt),
                  [card.blockCode, choice.blockCode].allSatisfy({ $0 == nil || $0 == "needs-review" || $0 == "auth-required" })
            else { return .review }
            return choice.requiresAuth == "none" && card.requiresAuth == "none" && choice.opensPrompt == "none"
                && card.blockCode != "auth-required" && choice.blockCode != "auth-required" ? .direct : .authenticate
        }
        if card.kind == "step" || choice.actKind == "allow-step" || choice.actKind == "deny-step" {
            return .blocked(code: "needs-review", reason: reason ?? "Read the request and use the buttons to answer.")
        }
        if choice.requiresAuth != "none" || (selection != .alternative && card.requiresAuth != "none")
            || choice.opensPrompt == "password" || choice.opensPrompt == "passkey" || code == "auth-required" {
            return .authenticate
        }
        guard choice.swipeAllowed, !primary || card.swipeAllowed, code == nil else {
            return .blocked(code: code ?? "blocked", reason: reason ?? "Open the card to decide.")
        }
        if choice.opensPrompt == "note" { return .note }
        guard choice.opensPrompt == "none" || (choice.opensPrompt == "promote" && choice.actKind == "roadmap-promote") else {
            return .review
        }
        switch card.kind {
        case "plan", "result", "question", "flow", "unblock", "roadmap", "roadmap-change", "batch", "merge",
             "approve-plan", "roadmap-inbox":
            return .direct
        default:
            return .review
        }
    }
}
