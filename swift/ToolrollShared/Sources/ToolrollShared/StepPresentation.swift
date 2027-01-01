import Foundation

public struct PresentedStepFile: Equatable, Hashable, Sendable, Identifiable {
    public let path: String
    public let name: String
    public let directory: String?
    public let lineRange: String?

    public var id: String {
        lineRange.map { "\(path):\($0)" } ?? path
    }

    public init(path: String, lineRange: String? = nil) {
        let cleaned = path.trimmingCharacters(in: .whitespacesAndNewlines)
        self.path = cleaned
        let ns = cleaned as NSString
        let last = ns.lastPathComponent
        self.name = last.isEmpty ? cleaned : last
        let parent = ns.deletingLastPathComponent
        self.directory = parent.isEmpty || parent == "." || parent == "/" ? nil : parent
        self.lineRange = lineRange
    }
}

public struct PresentedStep: Equatable, Sendable, Identifiable {
    public enum Kind: String, Equatable, Sendable {
        case read
        case edit
        case search
        case git
        case build
        case test
        case command
        case lookup
        case plan
        case delegate
        case tool

        public var symbol: String {
            switch self {
            case .read: "doc.text"
            case .edit: "pencil"
            case .search: "magnifyingglass"
            case .git: "arrow.triangle.branch"
            case .build: "hammer"
            case .test: "checkmark.shield"
            case .command: "terminal"
            case .lookup: "globe"
            case .plan: "checklist"
            case .delegate: "person.2"
            case .tool: "wrench.and.screwdriver"
            }
        }
    }

    public let id: String
    public let kind: Kind
    public let verb: String
    public let files: [PresentedStepFile]
    public let badges: [String]
    public let detail: String?
    public let rawCommand: String?
    public let why: String?
    public let duration: String?
    public let ok: Bool?
    public let working: Bool

    public var symbol: String { kind.symbol }
}

public struct PresentedStepHeader: Equatable, Sendable {
    public let id: String
    public let headerTitle: String
    public let headerSymbol: String
    public let previewFiles: [PresentedStepFile]
    public let failedCount: Int
    public let working: Bool
    public let isSingleSimple: Bool
    public let singleItem: PresentedStep?
}

public struct PresentedStepGroup: Equatable, Sendable {
    public let id: String
    public let headerTitle: String
    public let headerSymbol: String
    public let sharedWhy: String?
    public let items: [PresentedStep]
    public let previewFiles: [PresentedStepFile]
    public let failedCount: Int
    public let working: Bool
}

private final class StepPresentationCache: @unchecked Sendable {
    static let shared = StepPresentationCache()
    private let lock = NSLock()
    private var groups: [String: PresentedStepGroup] = [:]
    private var order: [String] = []
    private let capacity = 256

    func group(for key: String, build: () -> PresentedStepGroup) -> PresentedStepGroup {
        lock.lock()
        if let hit = groups[key] {
            lock.unlock()
            return hit
        }
        lock.unlock()

        let built = build()
        lock.lock()
        if groups[key] == nil {
            if order.count >= capacity, let evicted = order.first {
                order.removeFirst()
                groups.removeValue(forKey: evicted)
            }
            groups[key] = built
            order.append(key)
        }
        lock.unlock()
        return built
    }
}

public extension TaskChatSteps {
    private var presentationCacheKey: String {
        let last = steps.last
        return "\(id)|\(steps.count)|\(failed)|\(working)|\(last?.id ?? "")|\(last?.endedAt ?? "")|\(last?.ok.map(String.init) ?? "")|\(last?.target?.count ?? 0)"
    }

    func collapsedHeader(now: Date = .distantPast) -> PresentedStepHeader {
        if steps.count == 1, let only = steps.first {
            let trimmedWhy = only.why?.trimmingCharacters(in: .whitespacesAndNewlines)
            let item = StepCommandParser.present(only, why: trimmedWhy?.isEmpty == true ? nil : trimmedWhy, now: now)
            let simple = item.why == nil && item.rawCommand == nil && item.files.count <= 1 && item.kind != .delegate
            return PresentedStepHeader(
                id: id,
                headerTitle: StepCommandParser.groupSummary(items: [item], fallback: words),
                headerSymbol: StepCommandParser.groupSymbol(items: [item], fallback: symbol),
                previewFiles: Array(item.files.prefix(3)),
                failedCount: failed,
                working: working,
                isSingleSimple: simple,
                singleItem: simple ? item : nil
            )
        }

        if steps.count > 24 {
            var seen = Set<String>()
            var previewFiles: [PresentedStepFile] = []
            for step in steps.prefix(6) {
                let item = StepCommandParser.present(step, why: nil, now: .distantPast)
                for file in item.files where seen.insert(file.path).inserted {
                    previewFiles.append(file)
                    if previewFiles.count >= 3 { break }
                }
                if previewFiles.count >= 3 { break }
            }
            return PresentedStepHeader(
                id: id,
                headerTitle: words,
                headerSymbol: symbol,
                previewFiles: previewFiles,
                failedCount: failed,
                working: working,
                isSingleSimple: false,
                singleItem: nil
            )
        }

        let group = presented(now: now)
        return PresentedStepHeader(
            id: group.id,
            headerTitle: group.headerTitle,
            headerSymbol: group.headerSymbol,
            previewFiles: group.previewFiles,
            failedCount: group.failedCount,
            working: group.working,
            isSingleSimple: false,
            singleItem: nil
        )
    }

    func presented(now: Date = .distantPast) -> PresentedStepGroup {
        if !working {
            return StepPresentationCache.shared.group(for: presentationCacheKey) {
                buildPresented(now: .distantPast)
            }
        }
        return buildPresented(now: now)
    }

    private func buildPresented(now: Date) -> PresentedStepGroup {
        let normalizedWhys = steps.map { step -> String? in
            let trimmed = step.why?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
            return trimmed.isEmpty ? nil : trimmed
        }

        let sharedWhy: String?
        if steps.count > 1,
           let firstWhy = normalizedWhys.first ?? nil,
           normalizedWhys.allSatisfy({ $0 == firstWhy })
        {
            sharedWhy = firstWhy
        } else {
            sharedWhy = nil
        }

        var items: [PresentedStep] = []
        items.reserveCapacity(steps.count)
        var previousWhy: String? = nil

        for (index, step) in steps.enumerated() {
            let rawWhy = normalizedWhys[index]
            let displayWhy: String?
            if sharedWhy != nil {
                displayWhy = nil
            } else if rawWhy == previousWhy {
                displayWhy = nil
            } else {
                displayWhy = rawWhy
            }
            previousWhy = rawWhy

            items.append(StepCommandParser.present(step, why: displayWhy, now: now))
        }

        var seenFiles = Set<String>()
        var previewFiles: [PresentedStepFile] = []
        for item in items {
            for file in item.files where seenFiles.insert(file.path).inserted {
                previewFiles.append(file)
                if previewFiles.count >= 3 { break }
            }
            if previewFiles.count >= 3 { break }
        }

        let headerTitle = StepCommandParser.groupSummary(items: items, fallback: words)
        let headerSymbol = StepCommandParser.groupSymbol(items: items, fallback: symbol)

        return PresentedStepGroup(
            id: id,
            headerTitle: headerTitle,
            headerSymbol: headerSymbol,
            sharedWhy: sharedWhy,
            items: items,
            previewFiles: previewFiles,
            failedCount: failed,
            working: working
        )
    }
}

enum StepCommandParser {
    static func present(_ step: TaskChatSteps.Step, why: String?, now: Date) -> PresentedStep {
        let target = step.target?.trimmingCharacters(in: .whitespacesAndNewlines)
        let nonEmpty = target.flatMap { $0.isEmpty ? nil : $0 }
        let dur = stepDuration(step, now: now)

        switch step.tool {
        case "read":
            let files = nonEmpty.map { [parseFileWithOptionalRange($0)] } ?? []
            return PresentedStep(
                id: step.id,
                kind: .read,
                verb: step.working ? "Reading" : "Read",
                files: files,
                badges: [],
                detail: files.isEmpty ? "a file" : nil,
                rawCommand: nil,
                why: why,
                duration: dur,
                ok: step.ok,
                working: step.working
            )
        case "edit":
            let files = nonEmpty.map { [parseFileWithOptionalRange($0)] } ?? []
            return PresentedStep(
                id: step.id,
                kind: .edit,
                verb: step.working ? "Editing" : "Edited",
                files: files,
                badges: [],
                detail: files.isEmpty ? "a file" : nil,
                rawCommand: nil,
                why: why,
                duration: dur,
                ok: step.ok,
                working: step.working
            )
        case "search":
            return PresentedStep(
                id: step.id,
                kind: .search,
                verb: step.working ? "Searching" : "Searched",
                files: [],
                badges: nonEmpty.map { [truncate($0, max: 60)] } ?? [],
                detail: nonEmpty == nil ? "project" : nil,
                rawCommand: nil,
                why: why,
                duration: dur,
                ok: step.ok,
                working: step.working
            )
        case "lookup":
            return PresentedStep(
                id: step.id,
                kind: .lookup,
                verb: step.webSearch ? (step.working ? "Searching web" : "Searched web") : (step.working ? "Looking up" : "Looked up"),
                files: [],
                badges: [],
                detail: nonEmpty.map { truncate($0, max: 72) } ?? "online",
                rawCommand: nil,
                why: why,
                duration: dur,
                ok: step.ok,
                working: step.working
            )
        case "plan":
            return PresentedStep(
                id: step.id,
                kind: .plan,
                verb: step.working ? "Updating plan" : "Updated plan",
                files: [],
                badges: [],
                detail: nil,
                rawCommand: nil,
                why: why,
                duration: dur,
                ok: step.ok,
                working: step.working
            )
        case "delegate":
            return PresentedStep(
                id: step.id,
                kind: .delegate,
                verb: step.working ? "Helper working" : "Helper",
                files: [],
                badges: [],
                detail: nonEmpty ?? "subagent",
                rawCommand: nil,
                why: why,
                duration: dur,
                ok: step.ok,
                working: step.working
            )
        case "command":
            if let cmd = nonEmpty {
                return parseShellCommand(cmd, step: step, why: why, duration: dur)
            }
            return PresentedStep(
                id: step.id,
                kind: .command,
                verb: step.working ? "Running" : "Ran",
                files: [],
                badges: [],
                detail: "a command",
                rawCommand: nil,
                why: why,
                duration: dur,
                ok: step.ok,
                working: step.working
            )
        default:
            return PresentedStep(
                id: step.id,
                kind: .tool,
                verb: step.working ? "Using tool" : "Used tool",
                files: [],
                badges: nonEmpty.map { [truncate($0, max: 60)] } ?? [],
                detail: nil,
                rawCommand: nil,
                why: why,
                duration: dur,
                ok: step.ok,
                working: step.working
            )
        }
    }

    private struct ParsedSegment {
        let kind: PresentedStep.Kind
        let files: [PresentedStepFile]
        let badge: String?
    }

    private static func parseShellCommand(
        _ raw: String,
        step: TaskChatSteps.Step,
        why: String?,
        duration: String?
    ) -> PresentedStep {
        let segments = splitCompoundShell(stripHeredocBodies(raw))
        var parsed: [ParsedSegment] = []
        parsed.reserveCapacity(segments.count)

        for seg in segments {
            let trimmed = stripRedirections(seg).trimmingCharacters(in: .whitespacesAndNewlines)
            guard !trimmed.isEmpty else { continue }
            parsed.append(classifySegment(trimmed))
        }

        if parsed.isEmpty {
            return PresentedStep(
                id: step.id,
                kind: .command,
                verb: step.working ? "Running" : "Ran",
                files: [],
                badges: [truncate(raw, max: 64)],
                detail: nil,
                rawCommand: raw.count > 64 || raw.contains("\n") ? raw : nil,
                why: why,
                duration: duration,
                ok: step.ok,
                working: step.working
            )
        }

        var files: [PresentedStepFile] = []
        var seenFileIds = Set<String>()
        var badges: [String] = []
        var seenBadges = Set<String>()

        for seg in parsed {
            for f in seg.files where seenFileIds.insert(f.id).inserted {
                files.append(f)
            }
            if let badge = seg.badge, !badge.isEmpty, seenBadges.insert(badge).inserted {
                badges.append(badge)
            }
        }

        let kinds = parsed.map(\.kind)
        let dominantKind = pickDominantKind(kinds: kinds, hasFiles: !files.isEmpty)
        let verb = verbFor(dominantKind, working: step.working)

        if dominantKind == .read && !files.isEmpty && badges.allSatisfy({ $0.isEmpty }) {
            badges = []
        }

        let isSimplified = segments.count > 1 || raw.count > 64 || raw.contains("\n") || !files.isEmpty
        return PresentedStep(
            id: step.id,
            kind: dominantKind,
            verb: verb,
            files: Array(files.prefix(8)),
            badges: Array(badges.prefix(4)),
            detail: files.count > 8 ? "+\(files.count - 8) more" : nil,
            rawCommand: isSimplified ? raw : nil,
            why: why,
            duration: duration,
            ok: step.ok,
            working: step.working
        )
    }

    private static func pickDominantKind(kinds: [PresentedStep.Kind], hasFiles: Bool) -> PresentedStep.Kind {
        let unique = Set(kinds)
        if unique.count == 1, let only = unique.first { return only }
        if unique.contains(.test) { return .test }
        if unique.contains(.build) { return .build }
        if unique.isSubset(of: [.read, .search]) { return unique.contains(.search) && !hasFiles ? .search : .read }
        if unique.contains(.search) && unique.contains(.git) { return .search }
        if unique.contains(.git) { return .git }
        if unique.contains(.read) && hasFiles { return .read }
        return kinds.first ?? .command
    }

    private static func verbFor(_ kind: PresentedStep.Kind, working: Bool) -> String {
        switch kind {
        case .read: working ? "Reading" : "Read"
        case .edit: working ? "Editing" : "Edited"
        case .search: working ? "Searching" : "Searched"
        case .git: working ? "Checking git" : "Git"
        case .build: working ? "Building" : "Built"
        case .test: working ? "Testing" : "Tested"
        case .command: working ? "Running" : "Ran"
        case .lookup: working ? "Looking up" : "Looked up"
        case .plan: working ? "Updating plan" : "Updated plan"
        case .delegate: working ? "Helper working" : "Helper"
        case .tool: working ? "Using tool" : "Used tool"
        }
    }

    private static func classifySegment(_ segment: String) -> ParsedSegment {
        let tokens = tokenizeShell(segment)
        guard !tokens.isEmpty else {
            return ParsedSegment(kind: .command, files: [], badge: truncate(segment, max: 56))
        }

        var idx = 0
        while idx < tokens.count && isEnvAssignment(tokens[idx]) {
            idx += 1
        }
        if idx < tokens.count && (tokens[idx] == "env" || tokens[idx] == "npx" || tokens[idx] == "xcrun") {
            let head = tokens[idx]
            if head == "env" {
                idx += 1
                while idx < tokens.count && (isEnvAssignment(tokens[idx]) || tokens[idx].hasPrefix("-")) {
                    idx += 1
                }
            }
        }
        guard idx < tokens.count else {
            return ParsedSegment(kind: .command, files: [], badge: truncate(segment, max: 56))
        }

        let cmd = (tokens[idx] as NSString).lastPathComponent.lowercased()
        let args = Array(tokens.dropFirst(idx + 1))

        switch cmd {
        case "cat", "bat", "less", "more":
            let files = extractFileArgs(args, skippingValueFlags: [])
            if !files.isEmpty {
                return ParsedSegment(kind: .read, files: files, badge: nil)
            }
            return ParsedSegment(kind: .read, files: [], badge: truncate(segment, max: 52))

        case "head", "tail":
            var lineRange: String? = nil
            var files: [PresentedStepFile] = []
            var i = 0
            while i < args.count {
                let a = args[i]
                if a == "-n" || a == "-c", i + 1 < args.count {
                    let count = args[i + 1].trimmingCharacters(in: CharacterSet(charactersIn: "'\""))
                    if a == "-n", Int(count) != nil {
                        lineRange = cmd == "head" ? "1–\(count)" : "last \(count)"
                    }
                    i += 2
                    continue
                }
                if a.hasPrefix("-n"), let num = Int(a.dropFirst(2)) {
                    lineRange = cmd == "head" ? "1–\(num)" : "last \(num)"
                    i += 1
                    continue
                }
                if a.hasPrefix("-") { i += 1; continue }
                if looksLikePath(a) {
                    files.append(PresentedStepFile(path: stripQuotes(a), lineRange: lineRange))
                }
                i += 1
            }
            if !files.isEmpty {
                return ParsedSegment(kind: .read, files: files, badge: nil)
            }
            return ParsedSegment(kind: .read, files: [], badge: truncate(segment, max: 52))

        case "sed":
            var lineRange: String? = nil
            var files: [PresentedStepFile] = []
            var i = 0
            var sawScript = false
            while i < args.count {
                let a = args[i]
                if a == "-n" || a == "-E" || a == "-r" {
                    i += 1
                    continue
                }
                if a == "-e", i + 1 < args.count {
                    lineRange = lineRange ?? parseSedLineRange(stripQuotes(args[i + 1]))
                    sawScript = true
                    i += 2
                    continue
                }
                if a.hasPrefix("-") { i += 1; continue }
                let unquoted = stripQuotes(a)
                if !sawScript {
                    if let parsed = parseSedLineRange(unquoted) {
                        lineRange = parsed
                        sawScript = true
                        i += 1
                        continue
                    }
                    sawScript = true
                    i += 1
                    continue
                }
                if looksLikePath(unquoted) {
                    files.append(PresentedStepFile(path: unquoted, lineRange: lineRange))
                }
                i += 1
            }
            if !files.isEmpty {
                return ParsedSegment(kind: .read, files: files, badge: nil)
            }
            return ParsedSegment(kind: .command, files: [], badge: truncate(segment, max: 52))

        case "nl":
            let files = extractFileArgs(args, skippingValueFlags: ["-b", "-v", "-i", "-s", "-w", "-n"])
            if !files.isEmpty {
                return ParsedSegment(kind: .read, files: files, badge: nil)
            }
            return ParsedSegment(kind: .read, files: [], badge: truncate(segment, max: 52))

        case "rg", "grep", "egrep", "fgrep", "ag", "fd", "find", "ls":
            let concise = summarizeSearch(cmd: cmd, args: args)
            let files = extractExplicitFileGlobsOrPaths(cmd: cmd, args: args)
            return ParsedSegment(kind: .search, files: files, badge: concise)

        case "git":
            return summarizeGit(args: args)

        case "npm", "pnpm", "yarn", "bun":
            return summarizeNodePackageManager(cmd: cmd, args: args)

        case "npx":
            let sub = args.first.map { stripQuotes($0) } ?? ""
            if sub == "vitest" || sub == "jest" || sub == "playwright" {
                let target = args.dropFirst().first(where: { !$0.hasPrefix("-") && $0 != "run" }).map(stripQuotes)
                let label = target.map { "\(sub) \((($0) as NSString).lastPathComponent)" } ?? sub
                let files = target.flatMap { looksLikePath($0) ? [PresentedStepFile(path: $0)] : nil } ?? []
                return ParsedSegment(kind: .test, files: files, badge: label)
            }
            if sub == "tsc" {
                return ParsedSegment(kind: .build, files: [], badge: "tsc")
            }
            let short = ([cmd] + args.prefix(2).map(stripQuotes)).joined(separator: " ")
            return ParsedSegment(kind: .command, files: [], badge: truncate(short, max: 48))

        case "vitest", "jest", "pytest", "playwright":
            let target = args.first(where: { !$0.hasPrefix("-") && $0 != "run" }).map(stripQuotes)
            let files = target.flatMap { looksLikePath($0) ? [PresentedStepFile(path: $0)] : nil } ?? []
            return ParsedSegment(kind: .test, files: files, badge: target.map { "\(cmd) \((($0) as NSString).lastPathComponent)" } ?? cmd)

        case "swift", "cargo", "xcodebuild":
            let sub = args.first(where: { !$0.hasPrefix("-") }).map(stripQuotes) ?? ""
            if sub == "test" || args.contains("test") || args.contains("test-without-building") {
                return ParsedSegment(kind: .test, files: [], badge: sub.isEmpty ? cmd : "\(cmd) \(sub)")
            }
            if sub == "build" || args.contains("build") || args.contains("archive") {
                return ParsedSegment(kind: .build, files: [], badge: sub.isEmpty ? cmd : "\(cmd) \(sub)")
            }
            let short = ([cmd] + args.prefix(2).map(stripQuotes)).joined(separator: " ")
            return ParsedSegment(kind: .command, files: [], badge: truncate(short, max: 48))

        case "python", "python3", "node", "bash", "sh", "zsh", "ruby", "perl":
            if let scriptArg = args.first(where: { !$0.hasPrefix("-") && !isHereDocToken($0) }) {
                let cleaned = stripQuotes(scriptArg)
                if looksLikePath(cleaned) {
                    return ParsedSegment(kind: .command, files: [PresentedStepFile(path: cleaned)], badge: cmd)
                }
            }
            if segment.contains("<<") {
                return ParsedSegment(kind: .command, files: [], badge: "\(cmd) script")
            }
            let short = ([cmd] + args.prefix(2).map(stripQuotes)).joined(separator: " ")
            return ParsedSegment(kind: .command, files: [], badge: truncate(short, max: 48))

        case "cd":
            return ParsedSegment(kind: .command, files: [], badge: nil)

        default:
            let short = ([cmd] + args.prefix(2).map(stripQuotes)).joined(separator: " ")
            return ParsedSegment(kind: .command, files: [], badge: truncate(short, max: 48))
        }
    }

    private static func summarizeSearch(cmd: String, args: [String]) -> String {
        if cmd == "rg" && args.contains("--files") {
            return "rg --files"
        }
        if cmd == "ls" {
            let dir = args.first(where: { !$0.hasPrefix("-") }).map(stripQuotes)
            return dir.map { "ls \(truncate($0, max: 32))" } ?? "ls"
        }
        if cmd == "find" || cmd == "fd" {
            let path = args.first(where: { !$0.hasPrefix("-") }).map(stripQuotes)
            return path.map { "\(cmd) \(truncate($0, max: 32))" } ?? cmd
        }
        var i = 0
        let valueFlags: Set<String> = ["-g", "--glob", "-t", "--type", "-C", "-A", "-B", "-m", "-f", "--max-depth"]
        while i < args.count {
            let a = args[i]
            if valueFlags.contains(a) { i += 2; continue }
            if a.hasPrefix("-") { i += 1; continue }
            return "\(cmd) \(truncate(stripQuotes(a), max: 36))"
        }
        return cmd
    }

    private static func extractExplicitFileGlobsOrPaths(cmd: String, args: [String]) -> [PresentedStepFile] {
        guard cmd == "rg" else { return [] }
        var out: [PresentedStepFile] = []
        var i = 0
        while i < args.count {
            if (args[i] == "-g" || args[i] == "--glob"), i + 1 < args.count {
                let candidate = stripQuotes(args[i + 1])
                if !candidate.contains("*"), !candidate.contains("?"), candidate.contains(".") {
                    out.append(PresentedStepFile(path: candidate))
                }
                i += 2
                continue
            }
            i += 1
        }
        return out
    }

    private static func summarizeGit(args: [String]) -> ParsedSegment {
        var i = 0
        while i < args.count {
            let a = args[i]
            if a == "-C" || a == "-c" || a == "--git-dir" || a == "--work-tree" {
                i += 2
                continue
            }
            if a.hasPrefix("-") { i += 1; continue }
            break
        }
        guard i < args.count else { return ParsedSegment(kind: .git, files: [], badge: "git") }
        let sub = stripQuotes(args[i])
        let rest = Array(args.dropFirst(i + 1))
        var label = "git \(sub)"
        if sub == "diff", rest.contains("--stat") {
            label = "git diff --stat"
        } else if sub == "status", rest.contains("--short") || rest.contains("-s") {
            label = "git status"
        } else if sub == "log" {
            label = "git log"
        }
        var files: [PresentedStepFile] = []
        if let sep = rest.firstIndex(of: "--") {
            for item in rest[(sep + 1)...] {
                let cleaned = stripQuotes(item)
                if looksLikePath(cleaned), cleaned.contains(".") {
                    files.append(PresentedStepFile(path: cleaned))
                }
            }
        }
        return ParsedSegment(kind: .git, files: files, badge: label)
    }

    private static func summarizeNodePackageManager(cmd: String, args: [String]) -> ParsedSegment {
        var i = 0
        var prefixDir: String? = nil
        while i < args.count {
            let a = args[i]
            if a == "--prefix" || a == "-C", i + 1 < args.count {
                prefixDir = stripQuotes(args[i + 1])
                i += 2
                continue
            }
            if a.hasPrefix("-") { i += 1; continue }
            break
        }
        guard i < args.count else { return ParsedSegment(kind: .command, files: [], badge: cmd) }
        let sub = stripQuotes(args[i])
        let next = i + 1 < args.count ? stripQuotes(args[i + 1]) : nil
        let suffix = prefixDir.map { " (\(($0 as NSString).lastPathComponent))" } ?? ""

        if sub == "ci" || sub == "install" || sub == "i" {
            return ParsedSegment(kind: .build, files: [], badge: "\(cmd) \(sub)\(suffix)")
        }
        if sub == "test" {
            return ParsedSegment(kind: .test, files: [], badge: "\(cmd) test\(suffix)")
        }
        if sub == "run", let script = next {
            let lower = script.lowercased()
            let kind: PresentedStep.Kind = (lower.contains("test") || lower.contains("e2e") || lower.contains("check") || lower.contains("lint"))
                ? .test
                : (lower.contains("build") || lower.contains("typecheck") || lower.contains("compile"))
                    ? .build
                    : .command
            return ParsedSegment(kind: kind, files: [], badge: "\(cmd) run \(script)\(suffix)")
        }
        return ParsedSegment(kind: .command, files: [], badge: "\(cmd) \(sub)\(suffix)")
    }

    static func groupSummary(items: [PresentedStep], fallback: String) -> String {
        if items.contains(where: \.working) { return fallback }
        guard items.count > 1 else {
            if let only = items.first {
                if only.kind == .read, !only.files.isEmpty {
                    return only.files.count == 1 ? "Read \(only.files[0].name)" : "Read \(only.files.count) files"
                }
                if only.kind == .edit, !only.files.isEmpty {
                    return only.files.count == 1 ? "Edited \(only.files[0].name)" : "Edited \(only.files.count) files"
                }
                if !only.badges.isEmpty {
                    return "\(only.verb) \(only.badges.joined(separator: ", "))"
                }
            }
            return fallback
        }

        var readFiles = Set<String>()
        var editFiles = Set<String>()
        var searches = 0
        var builds = 0
        var tests = 0
        var gits = 0
        var commands = 0
        var others = 0
        var order: [PresentedStep.Kind] = []

        func record(_ k: PresentedStep.Kind) {
            if !order.contains(k) { order.append(k) }
        }

        for item in items {
            switch item.kind {
            case .read:
                record(.read)
                if item.files.isEmpty {
                    readFiles.insert("unnamed-\(item.id)")
                } else {
                    for f in item.files { readFiles.insert(f.path) }
                }
            case .edit:
                record(.edit)
                if item.files.isEmpty {
                    editFiles.insert("unnamed-\(item.id)")
                } else {
                    for f in item.files { editFiles.insert(f.path) }
                }
            case .search:
                record(.search)
                searches += 1
            case .build:
                record(.build)
                builds += 1
            case .test:
                record(.test)
                tests += 1
            case .git:
                record(.git)
                gits += 1
            case .command:
                record(.command)
                commands += 1
            case .lookup, .plan, .delegate, .tool:
                others += 1
            }
        }

        guard others == 0 else { return fallback }
        var parts: [String] = []
        for kind in order {
            switch kind {
            case .read:
                parts.append(readFiles.count == 1 ? "read 1 file" : "read \(readFiles.count) files")
            case .edit:
                parts.append(editFiles.count == 1 ? "edited 1 file" : "edited \(editFiles.count) files")
            case .search:
                parts.append(searches == 1 ? "searched once" : "searched \(searches) times")
            case .build:
                parts.append(builds == 1 ? "built" : "ran \(builds) builds")
            case .test:
                parts.append(tests == 1 ? "ran tests" : "ran \(tests) test checks")
            case .git:
                parts.append(gits == 1 ? "checked git" : "ran \(gits) git commands")
            case .command:
                parts.append(commands == 1 ? "ran 1 command" : "ran \(commands) commands")
            default:
                break
            }
        }
        guard !parts.isEmpty else { return fallback }
        let joined = parts.joined(separator: ", ")
        return String(joined.prefix(1)).uppercased() + String(joined.dropFirst())
    }

    static func groupSymbol(items: [PresentedStep], fallback: String) -> String {
        guard !items.isEmpty else { return fallback }
        var counts: [PresentedStep.Kind: Int] = [:]
        for item in items { counts[item.kind, default: 0] += 1 }
        let maxCount = counts.values.max() ?? 0
        return items.first { counts[$0.kind] == maxCount }?.symbol ?? fallback
    }

    static func parseSedLineRange(_ expr: String) -> String? {
        let trimmed = expr.trimmingCharacters(in: .whitespacesAndNewlines)
        guard trimmed.hasSuffix("p") else { return nil }
        let body = String(trimmed.dropLast())
        if let comma = body.firstIndex(of: ",") {
            let start = body[..<comma]
            let end = body[body.index(after: comma)...]
            if Int(start) != nil && (Int(end) != nil || end == "$") {
                return "\(start)–\(end)"
            }
        } else if Int(body) != nil {
            return body
        }
        return nil
    }

    private static func parseFileWithOptionalRange(_ raw: String) -> PresentedStepFile {
        if let match = raw.range(of: ":(\\d+(?:-\\d+)?)$", options: .regularExpression) {
            let path = String(raw[..<match.lowerBound])
            let range = String(raw[match]).dropFirst().replacingOccurrences(of: "-", with: "–")
            return PresentedStepFile(path: path, lineRange: String(range))
        }
        return PresentedStepFile(path: raw)
    }

    private static func extractFileArgs(_ args: [String], skippingValueFlags: Set<String>) -> [PresentedStepFile] {
        var out: [PresentedStepFile] = []
        var i = 0
        while i < args.count {
            let a = args[i]
            if skippingValueFlags.contains(a) { i += 2; continue }
            if a.hasPrefix("-") { i += 1; continue }
            let unquoted = stripQuotes(a)
            if looksLikePath(unquoted) {
                out.append(PresentedStepFile(path: unquoted))
            }
            i += 1
        }
        return out
    }

    private static func stripHeredocBodies(_ input: String) -> String {
        guard input.contains("<<"), input.contains("\n") else { return input }
        let lines = input.split(separator: "\n", omittingEmptySubsequences: false).map(String.init)
        var kept: [String] = []
        var activeMarker: String? = nil
        for line in lines {
            if let marker = activeMarker {
                if line.trimmingCharacters(in: .whitespaces) == marker {
                    activeMarker = nil
                }
                continue
            }
            kept.append(line)
            if let range = line.range(of: #"<<-?\s*['"]?([A-Za-z_][A-Za-z0-9_]*)['"]?"#, options: .regularExpression) {
                let token = String(line[range])
                if let nameRange = token.range(of: #"[A-Za-z_][A-Za-z0-9_]*"#, options: .regularExpression) {
                    activeMarker = String(token[nameRange])
                }
            }
        }
        return kept.joined(separator: "\n")
    }

    private static func splitCompoundShell(_ input: String) -> [String] {
        var parts: [String] = []
        var current = ""
        var quote: Character? = nil
        var escaped = false
        let chars = Array(input)
        var i = 0
        while i < chars.count {
            let c = chars[i]
            if escaped {
                current.append(c)
                escaped = false
                i += 1
                continue
            }
            if c == "\\" && quote != "'" {
                escaped = true
                current.append(c)
                i += 1
                continue
            }
            if let q = quote {
                if c == q { quote = nil }
                current.append(c)
                i += 1
                continue
            }
            if c == "'" || c == "\"" {
                quote = c
                current.append(c)
                i += 1
                continue
            }
            if c == ";" || c == "\n" {
                let t = current.trimmingCharacters(in: .whitespacesAndNewlines)
                if !t.isEmpty { parts.append(t) }
                current = ""
                i += 1
                continue
            }
            if (c == "&" || c == "|") && i + 1 < chars.count && chars[i + 1] == c {
                let t = current.trimmingCharacters(in: .whitespacesAndNewlines)
                if !t.isEmpty { parts.append(t) }
                current = ""
                i += 2
                continue
            }
            current.append(c)
            i += 1
        }
        let tail = current.trimmingCharacters(in: .whitespacesAndNewlines)
        if !tail.isEmpty { parts.append(tail) }
        return parts
    }

    private static func stripRedirections(_ segment: String) -> String {
        var out = segment
        if let range = out.range(of: #"\s+(?:[0-9]*>>?|[0-9]*>&[0-9]+|&>)\s*.*$"#, options: .regularExpression) {
            if !out[..<range.lowerBound].contains("<<") {
                out.removeSubrange(range)
            }
        }
        return out
    }

    private static func tokenizeShell(_ input: String) -> [String] {
        var tokens: [String] = []
        var current = ""
        var quote: Character? = nil
        var escaped = false
        for c in input {
            if escaped {
                current.append(c)
                escaped = false
                continue
            }
            if c == "\\" && quote != "'" {
                escaped = true
                continue
            }
            if let q = quote {
                if c == q { quote = nil }
                else { current.append(c) }
                continue
            }
            if c == "'" || c == "\"" {
                quote = c
                continue
            }
            if c.isWhitespace {
                if !current.isEmpty {
                    tokens.append(current)
                    current = ""
                }
                continue
            }
            current.append(c)
        }
        if !current.isEmpty { tokens.append(current) }
        return tokens
    }

    private static func isEnvAssignment(_ token: String) -> Bool {
        guard let eq = token.firstIndex(of: "="), eq != token.startIndex else { return false }
        return token[..<eq].allSatisfy { $0.isLetter || $0.isNumber || $0 == "_" }
    }

    private static func isHereDocToken(_ token: String) -> Bool {
        token.hasPrefix("<<") || token == "-"
    }

    private static func stripQuotes(_ token: String) -> String {
        token.trimmingCharacters(in: CharacterSet(charactersIn: "'\""))
    }

    private static func looksLikePath(_ token: String) -> Bool {
        guard !token.isEmpty, token.count <= 260, !token.hasPrefix("-"), !token.contains("<<") else { return false }
        if token == "/dev/null" { return false }
        if token.contains("/") || token.hasPrefix(".") { return true }
        let ext = (token as NSString).pathExtension
        return !ext.isEmpty && ext.count <= 12 && ext.allSatisfy { $0.isLetter || $0.isNumber }
    }

    private static func stepDuration(_ step: TaskChatSteps.Step, now: Date) -> String? {
        guard let start = RelativeTime.date(step.startedAt) else { return nil }
        let end: Date? = step.working ? now : step.endedAt.flatMap(RelativeTime.date)
        guard let end else { return nil }
        let seconds = Int(max(0, end.timeIntervalSince(start)))
        return switch seconds {
        case ..<1: nil
        case ..<60: "\(seconds)s"
        case ..<3600: "\(seconds / 60)m \(seconds % 60)s"
        default: "\(seconds / 3600)h \(seconds % 3600 / 60)m"
        }
    }

    private static func truncate(_ text: String, max: Int) -> String {
        let single = text.replacingOccurrences(of: "\n", with: " ").trimmingCharacters(in: .whitespacesAndNewlines)
        guard single.count > max else { return single }
        return String(single.prefix(max - 1)) + "…"
    }
}
