import Foundation

public enum SyntaxLanguage: String, Sendable, CaseIterable {
    case swift, typescript, javascript, python, go, rust, ruby, java, kotlin, c, cpp, csharp, php, shell, css, json, yaml, toml, sql, html, markdown, plain

    public static func of(path: String) -> SyntaxLanguage {
        let name = (path as NSString).lastPathComponent.lowercased()
        if name == "dockerfile" || name == "makefile" || name.hasSuffix(".sh") || name.hasSuffix(".bash") || name.hasSuffix(".zsh") || name == ".zshrc" || name == ".bashrc" { return .shell }
        let ext = (name as NSString).pathExtension
        switch ext {
        case "swift": return .swift
        case "ts", "tsx", "mts", "cts": return .typescript
        case "js", "jsx", "mjs", "cjs": return .javascript
        case "py", "pyi": return .python
        case "go": return .go
        case "rs": return .rust
        case "rb", "rake": return .ruby
        case "java": return .java
        case "kt", "kts": return .kotlin
        case "c", "h": return .c
        case "cc", "cpp", "cxx", "hpp", "hh", "m", "mm": return .cpp
        case "cs": return .csharp
        case "php": return .php
        case "css", "scss", "less": return .css
        case "json", "jsonc": return .json
        case "yml", "yaml": return .yaml
        case "toml": return .toml
        case "sql": return .sql
        case "html", "htm", "xml", "svg", "vue", "svelte": return .html
        case "md", "markdown": return .markdown
        default: return .plain
        }
    }

    var lineComments: [String] {
        switch self {
        case .python, .ruby, .shell, .yaml, .toml: return ["#"]
        case .sql: return ["--"]
        case .php: return ["//", "#"]
        case .css, .json, .html, .markdown, .plain: return []
        default: return ["//"]
        }
    }

    var blockComment: (open: String, close: String)? {
        switch self {
        case .html, .markdown: return ("<!--", "-->")
        case .python, .ruby, .shell, .yaml, .toml, .sql, .json, .plain: return nil
        default: return ("/*", "*/")
        }
    }

    var quotes: Set<Character> {
        switch self {
        case .typescript, .javascript: return ["\"", "'", "`"]
        case .go: return ["\"", "'", "`"]
        case .rust, .swift, .java, .kotlin, .c, .cpp, .csharp: return ["\""]
        case .markdown, .plain: return []
        default: return ["\"", "'"]
        }
    }

    var keywords: Set<String> {
        switch self {
        case .swift: return ["actor", "any", "as", "associatedtype", "async", "await", "break", "case", "catch", "class", "continue", "default", "defer", "deinit", "do", "else", "enum", "extension", "fallthrough", "false", "fileprivate", "final", "for", "func", "guard", "if", "import", "in", "init", "inout", "internal", "is", "let", "lazy", "mutating", "nil", "nonisolated", "open", "operator", "override", "private", "protocol", "public", "repeat", "rethrows", "return", "self", "Self", "some", "static", "struct", "subscript", "super", "switch", "throw", "throws", "true", "try", "typealias", "var", "weak", "where", "while"]
        case .typescript, .javascript: return ["abstract", "as", "async", "await", "break", "case", "catch", "class", "const", "continue", "debugger", "declare", "default", "delete", "do", "else", "enum", "export", "extends", "false", "finally", "for", "from", "function", "get", "if", "implements", "import", "in", "instanceof", "interface", "keyof", "let", "namespace", "new", "null", "of", "private", "protected", "public", "readonly", "return", "satisfies", "set", "static", "super", "switch", "this", "throw", "true", "try", "type", "typeof", "undefined", "var", "void", "while", "yield"]
        case .python: return ["False", "None", "True", "and", "as", "assert", "async", "await", "break", "class", "continue", "def", "del", "elif", "else", "except", "finally", "for", "from", "global", "if", "import", "in", "is", "lambda", "match", "nonlocal", "not", "or", "pass", "raise", "return", "self", "try", "while", "with", "yield"]
        case .go: return ["break", "case", "chan", "const", "continue", "default", "defer", "else", "fallthrough", "false", "for", "func", "go", "goto", "if", "import", "interface", "map", "nil", "package", "range", "return", "select", "struct", "switch", "true", "type", "var"]
        case .rust: return ["as", "async", "await", "break", "const", "continue", "crate", "dyn", "else", "enum", "extern", "false", "fn", "for", "if", "impl", "in", "let", "loop", "match", "mod", "move", "mut", "pub", "ref", "return", "self", "Self", "static", "struct", "super", "trait", "true", "type", "unsafe", "use", "where", "while"]
        case .ruby: return ["alias", "and", "begin", "break", "case", "class", "def", "defined?", "do", "else", "elsif", "end", "ensure", "false", "for", "if", "in", "module", "next", "nil", "not", "or", "redo", "rescue", "retry", "return", "self", "super", "then", "true", "undef", "unless", "until", "when", "while", "yield"]
        case .java, .kotlin, .csharp: return ["abstract", "as", "async", "await", "break", "case", "catch", "class", "const", "continue", "data", "default", "do", "else", "enum", "extends", "false", "final", "finally", "for", "fun", "if", "implements", "import", "in", "interface", "internal", "is", "namespace", "new", "null", "object", "open", "override", "package", "private", "protected", "public", "return", "sealed", "static", "string", "super", "switch", "this", "throw", "throws", "true", "try", "using", "val", "var", "void", "when", "while"]
        case .c, .cpp: return ["auto", "bool", "break", "case", "char", "class", "const", "constexpr", "continue", "default", "delete", "do", "double", "else", "enum", "extern", "false", "float", "for", "if", "include", "inline", "int", "long", "namespace", "new", "nullptr", "private", "protected", "public", "return", "short", "signed", "sizeof", "static", "struct", "switch", "template", "this", "true", "typedef", "union", "unsigned", "using", "virtual", "void", "while"]
        case .php: return ["array", "as", "break", "case", "class", "const", "continue", "default", "echo", "else", "elseif", "extends", "false", "foreach", "function", "if", "implements", "interface", "namespace", "new", "null", "private", "protected", "public", "return", "static", "switch", "this", "true", "try", "use", "while"]
        case .shell: return ["case", "do", "done", "elif", "else", "esac", "exit", "export", "fi", "for", "function", "if", "in", "local", "return", "set", "then", "until", "while"]
        case .sql: return ["and", "as", "by", "create", "delete", "from", "group", "having", "in", "index", "insert", "into", "join", "left", "limit", "not", "null", "on", "or", "order", "primary", "select", "set", "table", "update", "values", "where", "AND", "AS", "BY", "CREATE", "DELETE", "FROM", "GROUP", "INSERT", "INTO", "JOIN", "LIMIT", "NOT", "NULL", "ON", "OR", "ORDER", "SELECT", "SET", "TABLE", "UPDATE", "VALUES", "WHERE"]
        case .json, .yaml, .toml: return ["true", "false", "null", "yes", "no"]
        case .css, .html, .markdown, .plain: return []
        }
    }
}

public enum SyntaxKind: String, Sendable, Equatable {
    case keyword, string, comment, number, type
}

public struct SyntaxToken: Equatable, Sendable {
    public let start: Int
    public let length: Int
    public let kind: SyntaxKind

    public init(start: Int, length: Int, kind: SyntaxKind) {
        self.start = start
        self.length = length
        self.kind = kind
    }
}

public struct SyntaxHighlighter: Sendable {
    private struct Rules: Sendable {
        let lineComments: [[UInt16]]
        let block: ([UInt16], [UInt16])?
        let quotes: Set<UInt16>
        let keywords: Set<String>

        init(_ language: SyntaxLanguage) {
            lineComments = language.lineComments.map { Array($0.utf16) }
            block = language.blockComment.map { (Array($0.open.utf16), Array($0.close.utf16)) }
            quotes = Set(language.quotes.compactMap { $0.utf16.first })
            keywords = language.keywords
        }
    }

    private static let rulesByLanguage = Dictionary(uniqueKeysWithValues: SyntaxLanguage.allCases.map { ($0, Rules($0)) })
    private let rules: Rules
    public let language: SyntaxLanguage
    public private(set) var inBlockComment = false

    public init(language: SyntaxLanguage) {
        self.language = language
        rules = Self.rulesByLanguage[language] ?? Rules(language)
    }

    public static let maxLineLength = 1_000

    mutating func advanceCommentState(_ line: String) {
        guard let first = rules.block?.0.first, inBlockComment || line.utf16.contains(first) else { return }
        _ = scan(line, emit: false)
    }

    public mutating func tokens(_ line: String) -> [SyntaxToken] {
        scan(line, emit: true)
    }

    private mutating func scan(_ line: String, emit: Bool) -> [SyntaxToken] {
        guard language != .plain, language != .markdown || line.contains("<!--") || inBlockComment else { return [] }
        let chars = Array(line.utf16)
        guard chars.count <= Self.maxLineLength else { return [] }
        var out: [SyntaxToken] = []
        var i = 0
        let n = chars.count
        let block = rules.block

        func starts(_ pattern: [UInt16], at index: Int) -> Bool {
            guard index + pattern.count <= n else { return false }
            for (offset, unit) in pattern.enumerated() where chars[index + offset] != unit { return false }
            return true
        }
        func isIdentStart(_ c: UInt16) -> Bool { (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c == 95 || c == 36 || c > 127 }
        func isIdent(_ c: UInt16) -> Bool { isIdentStart(c) || (c >= 48 && c <= 57) }
        func isDigit(_ c: UInt16) -> Bool { c >= 48 && c <= 57 }

        if inBlockComment, let (_, close) = block {
            var j = 0
            while j < n, !starts(close, at: j) { j += 1 }
            if j < n {
                j += close.count
                inBlockComment = false
            }
            if emit { out.append(SyntaxToken(start: 0, length: j, kind: .comment)) }
            i = j
        }
        while i < n {
            let c = chars[i]
            if let (open, close) = block, starts(open, at: i) {
                var j = i + open.count
                while j < n, !starts(close, at: j) { j += 1 }
                if j < n { j += close.count } else { inBlockComment = true }
                if emit { out.append(SyntaxToken(start: i, length: j - i, kind: .comment)) }
                i = j
                continue
            }
            if rules.lineComments.contains(where: { starts($0, at: i) }) {
                if language == .shell || language == .yaml || language == .toml || language == .python || language == .ruby, c == 35, i > 0, chars[i - 1] != 32, chars[i - 1] != 9 {
                    i += 1
                    continue
                }
                if emit { out.append(SyntaxToken(start: i, length: n - i, kind: .comment)) }
                break
            }
            if rules.quotes.contains(c) {
                var j = i + 1
                while j < n {
                    if chars[j] == 92 { j += 2; continue }
                    if chars[j] == c { j += 1; break }
                    j += 1
                }
                j = min(j, n)
                if emit { out.append(SyntaxToken(start: i, length: j - i, kind: .string)) }
                i = j
                continue
            }
            if isDigit(c), i == 0 || !isIdent(chars[i - 1]) {
                var j = i + 1
                while j < n, isIdent(chars[j]) || chars[j] == 46 { j += 1 }
                if emit { out.append(SyntaxToken(start: i, length: j - i, kind: .number)) }
                i = j
                continue
            }
            if isIdentStart(c) {
                var j = i + 1
                while j < n, isIdent(chars[j]) || (language == .ruby && chars[j] == 63) { j += 1 }
                guard emit else { i = j; continue }
                let word = String(decoding: chars[i..<j], as: UTF16.self)
                if rules.keywords.contains(word) {
                    out.append(SyntaxToken(start: i, length: j - i, kind: .keyword))
                } else if language != .shell, language != .sql, let first = word.unicodeScalars.first, CharacterSet.uppercaseLetters.contains(first), word.count > 1,
                          word.contains(where: { $0.isLowercase }) {
                    out.append(SyntaxToken(start: i, length: j - i, kind: .type))
                }
                i = j
                continue
            }
            i += 1
        }
        return out
    }
}
