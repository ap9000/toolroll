import Foundation

/// Hides anything shaped like a password or key before text leaves the app's own storage (widgets, the Lock Screen,
/// Live Activities, Siri). The shapes are the Mac's high-confidence `SECRET_PATTERNS` (src/evidence.ts), so the phone
/// and the Mac agree on what counts (test/fixtures/companion-secrets.json runs the same cases on both sides).
///
/// A field with any secret shape in it is replaced whole by "[hidden]", never patched in place: a pattern matches a
/// key's recognisable head (a PEM or PuTTY header line, a prefix), and the body after it would survive a partial
/// replacement.
public enum CompanionSecretRedactor {
    public static let mask = "[hidden]"

    /// The Mac's patterns, in the same order. A key whose alphabet has "-" ends where its alphabet does.
    static let patterns: [NSRegularExpression] = [
        #"-----BEGIN [A-Z ]*PRIVATE KEY-----"#,
        #"\b(?:AKIA|ASIA)[0-9A-Z]{16}\b"#,
        #"\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{36}\b|github_pat_[A-Za-z0-9_]{22,}"#,
        #"\bxox[baprs]-[A-Za-z0-9-]{10,}(?:\b|(?![\w-]))"#,
        #"_authToken\s*=\s*[^\s$][^\s]*"#,
        #"\bsk-[A-Za-z0-9_-]{32,}(?:\b|(?![\w-]))"#,
        #"\b(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{24,}\b|\bwhsec_[A-Za-z0-9]{24,}\b"#,
        #"\bAIza[0-9A-Za-z_-]{35}(?:\b|(?![\w-]))"#,
        #"\bglpat-[A-Za-z0-9_-]{20,}(?:\b|(?![\w-]))"#,
        #"\b\d{8,10}:AA[A-Za-z0-9_-]{33}(?:\b|(?![\w-]))"#,
        #"\b[MN][A-Za-z\d]{23,25}\.[\w-]{6}\.[\w-]{27,}(?:\b|(?![\w-]))"#,
        #"(?i)\b[a-z][a-z0-9+.-]*://[^\s:@/]+:[^\s:@/]{3,}@[^\s/]+"#,
        #"PuTTY-User-Key-File-\d+:"#,
        #"(?i)\b(?:aws_secret_access_key|SecretAccessKey)\b["']?\s*[=:]\s*["']?[A-Za-z0-9/+]{40}"#,
        // Phone only: a JSON Web Token (a session someone pasted into a title).
        #"\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}"#,
    ].map { try! NSRegularExpression(pattern: $0) }

    /// True when `text` holds anything shaped like a password or key.
    public static func containsSecret(_ text: String) -> Bool {
        let lines = text.split(omittingEmptySubsequences: true, whereSeparator: \.isNewline).map(String.init)
        return ([text] + lines).contains { candidate in
            let range = NSRange(candidate.startIndex..., in: candidate)
            return patterns.contains { $0.firstMatch(in: candidate, range: range) != nil }
        }
    }

    /// `text` unchanged, or "[hidden]" for the whole field when any part of it looks like a password or key.
    public static func redact(_ text: String) -> String {
        containsSecret(text) ? mask : text
    }

    /// One line for a small surface: the whole field hidden if any of it looks like a secret (checked on the raw text,
    /// line by line as the Mac does, and again once flattened), whitespace collapsed, control characters dropped, at
    /// most `limit` characters (cut with "…"). Nil when nothing readable is left.
    public static func displayLine(_ text: String?, limit: Int) -> String? {
        guard let text else { return nil }
        if containsSecret(text) { return mask }
        let printable = String(String.UnicodeScalarView(text.unicodeScalars.map {
            CharacterSet.controlCharacters.contains($0) || CharacterSet.newlines.contains($0) ? " " : $0
        }))
        let collapsed = redact(printable).split(whereSeparator: \.isWhitespace).joined(separator: " ")
        guard !collapsed.isEmpty else { return nil }
        guard collapsed.count > limit, limit > 1 else { return collapsed }
        return String(collapsed.prefix(limit - 1)).trimmingCharacters(in: .whitespaces) + "…"
    }
}
