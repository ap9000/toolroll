public enum TurboWords {
    public static let alwaysAsks = "Deleting files or replacing whole files, sending data off this computer, installing software, and using secrets or files outside this chat."

    public static func automaticCount(_ count: Int) -> String {
        (count < 1000 ? String(count) : "1,000+") + " automatic"
    }
}

public extension DirectChatGuardrails {
    var projectCodeWarning: String? {
        scopes.contains { $0.id == "checks" } ? "Tests and builds run project code." : nil
    }
}
