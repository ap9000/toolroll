import AppKit
import Darwin
import SwiftUI
import ToolrollCore
import ToolrollShared
import ToolrollSharedUI

enum MacDiffPathResolver {
    static func resolveFileURL(
        relativePath: String,
        projectName: String?,
        recordedProjects: [ProjectRef],
        isLocalSession: Bool,
        isDemo: Bool
    ) -> URL? {
        guard isLocalSession, !isDemo, let projectName else { return nil }
        guard let root = trustedProjectRoot(projectName: projectName, recordedProjects: recordedProjects) else { return nil }
        return resolveFileURL(relativePath: relativePath, withinRoot: root)
    }

    static func trustedProjectRoot(projectName: String, recordedProjects: [ProjectRef]) -> String? {
        guard !projectName.isEmpty else { return nil }
        let matches = recordedProjects.filter { projectName.hasPrefix("/") ? $0.path == projectName : $0.name == projectName }
        guard matches.count == 1, let path = matches.first?.path, path.hasPrefix("/"), !path.contains("\0") else { return nil }
        return path
    }

    static func resolveFileURL(relativePath: String, withinRoot rootPath: String) -> URL? {
        guard isSafeRelativePath(relativePath) else { return nil }
        guard let rootReal = canonicalPath(rootPath) else { return nil }
        let candidate = (rootReal as NSString).appendingPathComponent(relativePath)
        guard let candidateReal = canonicalPath(candidate) else { return nil }
        let prefix = rootReal.hasSuffix("/") ? rootReal : rootReal + "/"
        let url = URL(fileURLWithPath: candidateReal)
        guard rootReal != "/", candidateReal.utf8.elementsEqual(candidate.utf8), candidateReal.hasPrefix(prefix),
              (try? url.resourceValues(forKeys: [.isRegularFileKey]))?.isRegularFile == true else { return nil }
        return url
    }

    static func isSafeRelativePath(_ path: String) -> Bool {
        guard !path.isEmpty, !path.hasPrefix("/"), !path.contains("\0") else { return false }
        let parts = path.split(separator: "/", omittingEmptySubsequences: false)
        return !parts.contains(where: { $0.isEmpty || $0 == ".." || $0 == "." })
    }

    private static func canonicalPath(_ path: String) -> String? {
        guard let resolved = realpath(path, nil) else { return nil }
        defer { free(resolved) }
        return String(cString: resolved)
    }
}

struct MacDiffFileActions: View {
    let store: WorkbenchStore
    let project: String?
    let path: String

    private var file: URL? {
        MacDiffPathResolver.resolveFileURL(
            relativePath: path, projectName: project, recordedProjects: store.projectsRead?.projects ?? [],
            isLocalSession: store.isLocalSession, isDemo: store.activeProfile.isDemo
        )
    }

    var body: some View {
        if let shown = file {
            let pressed = store.pressed
            Menu {
                Button("Open project file in TextEdit") { open(shown, on: pressed, reveal: false) }
                Button("Reveal project file in Finder") { open(shown, on: pressed, reveal: true) }
            } label: {
                Label("Project file", systemImage: "ellipsis")
                    .labelStyle(.iconOnly)
            }
            .menuStyle(.borderlessButton)
            .menuIndicator(.hidden)
            .fixedSize()
            .help(shown.path)
            .accessibilityLabel("Project file actions for \(path)")
        }
    }

    private func open(_ shown: URL, on pressed: Pressed, reveal: Bool) {
        guard store.isCurrent(pressed) else { return }
        guard let file, file == shown else {
            store.notice = WorkbenchNotice(kind: .refusal, message: "The project file changed or is unavailable.")
            return
        }
        if reveal {
            NSWorkspace.shared.activateFileViewerSelecting([file])
        } else {
            let editor = URL(fileURLWithPath: "/System/Applications/TextEdit.app")
            NSWorkspace.shared.open([file], withApplicationAt: editor, configuration: .init()) { [store] _, error in
                guard error != nil else { return }
                Task { @MainActor in
                    if store.isCurrent(pressed) {
                        store.notice = WorkbenchNotice(kind: .refusal, message: "Couldn’t open the project file in TextEdit.")
                    }
                }
            }
        }
    }
}

struct MacDiffCommentIndex {
    let savedByKey: [DiffLineKey: [InlineDiffComment]]
    let queuedByKey: [DiffLineKey: [InlineDiffComment]]
    let queuedCountByPath: [String: Int]

    init(
        saved: [InlineDiffComment],
        queued: [InlineDiffComment],
        scope: DiffScopeMode? = nil,
        patch: String? = nil
    ) {
        var savedMap: [DiffLineKey: [InlineDiffComment]] = [:]
        for item in saved {
            let key = DiffLineKey(path: item.path, side: item.old ? "old" : "new", line: item.line)
            savedMap[key, default: []].append(item)
        }
        var queuedMap: [DiffLineKey: [InlineDiffComment]] = [:]
        var pathCounts: [String: Int] = [:]
        for item in queued {
            pathCounts[item.path, default: 0] += 1
            if let scope, item.scope != scope { continue }
            if let patch, item.patch != patch { continue }
            let anchorLine = item.endLine ?? item.line
            let key = DiffLineKey(path: item.path, side: item.old ? "old" : "new", line: anchorLine)
            queuedMap[key, default: []].append(item)
        }
        self.savedByKey = savedMap
        self.queuedByKey = queuedMap
        self.queuedCountByPath = pathCounts
    }

    private func notes(_ index: [DiffLineKey: [InlineDiffComment]], for line: DiffRowLine) -> [InlineDiffComment] {
        guard let key = line.key else { return [] }
        let notes = index[key] ?? []
        guard line.kind == .context, let old = line.oldLine else { return notes }
        return notes + (index[DiffLineKey(path: key.path, side: "old", line: old)] ?? [])
    }

    func saved(for line: DiffRowLine) -> [InlineDiffComment] { notes(savedByKey, for: line) }
    func queued(for line: DiffRowLine) -> [InlineDiffComment] { notes(queuedByKey, for: line) }

    func queuedCount(for path: String) -> Int {
        queuedCountByPath[path] ?? 0
    }
}

struct MacDiffRows: Sendable {
    let unified: [DiffRow]
    let paired: [DiffSideBySideRow]

    @concurrent
    static func prepare(_ input: DiffReviewLayout.Input, mode: DiffDisplayMode) async -> Self {
        let rows = await input.prepare().rows
        if mode == .sideBySide { return Self(unified: [], paired: DiffReviewLayout.sideBySideRows(from: rows)) }
        return Self(unified: rows, paired: [])
    }

    static func chat(_ file: ParsedUnifiedDiffFile, mode: DiffDisplayMode, unfolded: Set<String> = []) async -> Self {
        let body = ResultDiffFileBody(file: 0, path: file.path, meta: ["+++ /dev/null"], hunks: file.hunks)
        return await prepare(.init(body: body, complete: false, unfolded: unfolded), mode: mode)
    }
}

struct MacPatchIndex: Sendable {
    let revision = UUID()
    let files: [ParsedUnifiedDiffFile]
    let fallback: [String]

    @concurrent
    static func read(_ source: String) async -> Self {
        let files = DiffReviewEngine.parseUnifiedDiff(source)
        return Self(files: files, fallback: files.isEmpty ? source.components(separatedBy: "\n") : [])
    }

    @concurrent
    static func targets(_ files: [ParsedUnifiedDiffFile], mode: DiffDisplayMode, query: String?, unfolded: [String: Set<String>] = [:]) async -> [String] {
        let needle = query?.trimmingCharacters(in: .whitespacesAndNewlines)
        guard needle != "" else { return [] }
        var ids = [String]()
        for file in files {
            if Task.isCancelled { return [] }
            for (h, hunk) in file.hunks.enumerated() {
                let lines = hunk.lines
                func id(_ i: Int) -> String { "l:\(h):\(i)" }
                var i = 0
                while i < lines.count {
                    let first = i
                    while i < lines.count, lines[i].kind == .deletion { i += 1 }
                    let mid = i
                    while i < lines.count, lines[i].kind == .addition { i += 1 }
                    if first == i {
                        if lines[i].kind == .context {
                            while i < lines.count, lines[i].kind == .context { i += 1 }
                        } else {
                            i += 1
                        }
                        guard let needle else { continue }
                        let folded = i - first >= DiffReviewLayout.foldAt && unfolded[file.path]?.contains("f:\(h):\(first)") != true
                        let end = i == lines.count ? i : i - DiffReviewLayout.foldKeep
                        for n in first..<i {
                            if folded && n >= first + DiffReviewLayout.foldKeep && n < end { continue }
                            if lines[n].text.localizedCaseInsensitiveContains(needle) { ids.append("\(file.path)|\(id(n))") }
                        }
                    } else if mode == .unified {
                        for n in first..<i {
                            if let needle, !lines[n].text.localizedCaseInsensitiveContains(needle) { continue }
                            ids.append("\(file.path)|\(id(n))")
                            if needle == nil { break }
                        }
                    } else {
                        for n in 0..<max(mid - first, i - mid) {
                            let left = first + n < mid ? first + n : nil
                            let right = mid + n < i ? mid + n : nil
                            if let needle, ![left, right].compactMap({ $0 }).contains(where: { lines[$0].text.localizedCaseInsensitiveContains(needle) }) { continue }
                            ids.append("\(file.path)|sbs:\(left.map(id) ?? "_"):\(right.map(id) ?? "_")")
                            if needle == nil { break }
                        }
                    }
                }
            }
        }
        return ids
    }
}

@MainActor
private final class AttributedLine {
    private struct Key: Equatable {
        let line: DiffRowLine
        let query: String
        let active: Bool
        let palette: ToolrollSharedUI.Theme
        let overrides: CustomThemePalette?
        let scheme: ColorScheme
    }

    private var last: (Key, AttributedString)?

    func text(_ line: DiffRowLine, query: String, active: Bool, scheme: ColorScheme) -> AttributedString {
        let theme = WorkspaceThemeEngine.shared
        let key = Key(line: line, query: query, active: active, palette: theme.appearance.value.palette,
                      overrides: theme.config.effectiveCustomPalette, scheme: scheme)
        if let last, last.0 == key, last.0.line.text.utf8.elementsEqual(line.text.utf8) { return last.1 }
        let result = MacDiffSyntaxRenderer.attributedCode(for: line, searchQuery: query, isActiveSearchRow: active)
        last = (key, result)
        return result
    }
}

enum MacDiffSyntaxRenderer {
    @MainActor
    static func attributedCode(
        for line: DiffRowLine,
        searchQuery: String,
        isActiveSearchRow: Bool
    ) -> AttributedString {
        let raw = line.text.isEmpty ? " " : line.text
        var result = AttributedString(raw)
        let palette = ToolrollPalette.terminal

        let baseColor: Color = line.kind == .meta ? ToolrollPalette.muted : ToolrollPalette.ink
        result.foregroundColor = baseColor

        let total = raw.utf16.count

        func attrRange(utf16Start: Int, utf16End: Int) -> Range<AttributedString.Index>? {
            let low = max(0, min(utf16Start, total))
            let high = max(low, min(utf16End, total))
            guard low < high else { return nil }
            guard let stringRange = Range(NSRange(location: low, length: high - low), in: raw) else { return nil }
            return Range(stringRange, in: result)
        }

        if line.kind != .meta {
            for token in line.tokens {
                guard let range = attrRange(utf16Start: token.start, utf16End: token.start + token.length) else { continue }
                result[range].foregroundColor = color(for: token.kind, palette: palette)
            }
        }

        let wordHighlight: Color? = switch line.kind {
        case .addition: DesignTokens.diffAdded.opacity(0.26)
        case .deletion: DesignTokens.diffRemoved.opacity(0.26)
        default: nil
        }
        if let wordHighlight {
            for span in line.words {
                guard let range = attrRange(utf16Start: span.lowerBound, utf16End: span.upperBound) else { continue }
                result[range].backgroundColor = wordHighlight
            }
        }

        let needle = searchQuery.trimmingCharacters(in: .whitespacesAndNewlines)
        if !needle.isEmpty, !line.text.isEmpty {
            var cursor = raw.startIndex
            while cursor < raw.endIndex,
                  let found = raw.range(of: needle, options: [.caseInsensitive], range: cursor..<raw.endIndex) {
                if let attrFound = Range(found, in: result) {
                    result[attrFound].backgroundColor = isActiveSearchRow
                        ? ToolrollPalette.tint.opacity(0.36)
                        : ToolrollPalette.warning.opacity(0.32)
                }
                cursor = found.upperBound
            }
        }

        return result
    }

    private static func color(for kind: SyntaxKind, palette: ThemeColors) -> Color {
        switch kind {
        case .keyword: return palette.syntaxKeyword
        case .string: return palette.syntaxString
        case .number: return palette.syntaxNumber
        case .comment: return palette.syntaxComment
        case .type: return palette.syntaxFunction
        }
    }
}

struct MacDiffFindBar: View {
    @Binding var query: String
    let matchCount: Int
    let activeIndex: Int
    @FocusState.Binding var isFocused: Bool
    let onPrevious: () -> Void
    let onNext: () -> Void
    let onClose: () -> Void

    private var statusText: String {
        let trimmed = query.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return "" }
        if matchCount == 0 { return "No matches" }
        return "\(min(activeIndex + 1, matchCount)) of \(matchCount)"
    }

    var body: some View {
        HStack(spacing: 6) {
            HStack(spacing: 5) {
                Image(systemName: "magnifyingglass")
                    .font(.system(size: 10.5))
                    .foregroundStyle(ToolrollPalette.muted)
                    .accessibilityHidden(true)
                TextField("Find in diff…", text: $query)
                    .textFieldStyle(.plain)
                    .font(.system(size: 11.5))
                    .foregroundStyle(ToolrollPalette.ink)
                    .focused($isFocused)
                    .accessibilityLabel("Find in diff")
                    .onSubmit {
                        if NSEvent.modifierFlags.contains(.shift) {
                            onPrevious()
                        } else {
                            onNext()
                        }
                    }
                if !query.isEmpty {
                    Button {
                        query = ""
                    } label: {
                        Image(systemName: "xmark.circle.fill")
                            .font(.system(size: 10.5))
                            .foregroundStyle(ToolrollPalette.muted)
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel("Clear search")
                }
            }
            .padding(.horizontal, 8)
            .padding(.vertical, 4)
            .background(ToolrollPalette.field, in: RoundedRectangle(cornerRadius: DesignTokens.radiusSm, style: .continuous))

            if !statusText.isEmpty {
                Text(statusText)
                    .font(.system(size: 10.5).monospacedDigit())
                    .foregroundStyle(matchCount == 0 ? ToolrollPalette.danger : ToolrollPalette.muted)
                    .fixedSize()
            }

            Button(action: onPrevious) {
                Image(systemName: "chevron.up")
                    .font(.system(size: 10, weight: .semibold))
            }
            .buttonStyle(ToolrollIconButtonStyle(size: 22))
            .disabled(matchCount == 0)
            .help("Previous match")
            .accessibilityLabel("Previous match")

            Button(action: onNext) {
                Image(systemName: "chevron.down")
                    .font(.system(size: 10, weight: .semibold))
            }
            .buttonStyle(ToolrollIconButtonStyle(size: 22))
            .disabled(matchCount == 0)
            .help("Next match")
            .accessibilityLabel("Next match")

            Button(action: onClose) {
                Image(systemName: "xmark")
                    .font(.system(size: 10, weight: .semibold))
            }
            .buttonStyle(ToolrollIconButtonStyle(size: 22))
            .keyboardShortcut(isFocused ? .cancelAction : nil)
            .help("Close find")
            .accessibilityLabel("Close find")
        }
        .padding(.horizontal, 10)
        .padding(.vertical, 6)
        .background(ToolrollPalette.raised)
    }
}

struct MacDiffCodeView: View {
    let rows: [DiffRow]
    let sideBySideRows: [DiffSideBySideRow]
    let displayMode: DiffDisplayMode
    let quoteOld: Bool
    let selectedRange: ClosedRange<Int>?
    @Binding var commentDraft: String
    let comments: MacDiffCommentIndex
    let searchQuery: String
    let activeMatchRowID: String?
    let loadingGapIDs: Set<String>
    let gapProblem: String?
    var compact: Bool = false
    var idPrefix: String = ""
    var canSaveInline: Bool = true
    var primaryQueueButton: Bool = true
    var canQuoteSelection: Bool = true
    var selectionWarning: String? = nil
    let onSelectLine: (DiffRowLine, Bool, Bool) -> Void
    let onUnfold: (String) -> Void
    let onExpandGap: ((DiffGap) -> Void)?
    let onQuote: () -> Void
    let onQueueComment: (String) -> Void
    let onSaveComment: ((String) -> Void)?
    let onCancelComment: () -> Void
    let onRemoveQueued: (UUID) -> Void

    static func accessibilitySummary(for line: DiffRowLine) -> String {
        let prefix: String
        switch line.kind {
        case .addition:
            prefix = line.newLine.map { "Added line \($0)" } ?? "Added line"
        case .deletion:
            prefix = line.oldLine.map { "Removed line \($0)" } ?? "Removed line"
        case .context:
            if let newLine = line.newLine {
                prefix = "Line \(newLine)"
            } else if let oldLine = line.oldLine {
                prefix = "Line \(oldLine)"
            } else {
                prefix = "Context line"
            }
        case .meta, .other:
            prefix = "Diff detail"
        }
        let body = line.text.trimmingCharacters(in: .whitespacesAndNewlines)
        return body.isEmpty ? "\(prefix), blank" : "\(prefix): \(body)"
    }

    static func isLine(_ line: DiffRowLine, inSelectedRange range: ClosedRange<Int>?, quoteOld: Bool) -> Bool {
        guard let range, let target = line.targetLine(forOldSide: quoteOld) else { return false }
        return range.contains(target)
    }

    static func isComposerAnchor(for line: DiffRowLine, selectedRange range: ClosedRange<Int>?, quoteOld: Bool) -> Bool {
        guard let range, let target = line.targetLine(forOldSide: quoteOld) else { return false }
        return range.upperBound == target
    }

    private var activeRangeLabel: String? {
        guard let range = selectedRange else { return nil }
        let suffix = quoteOld ? " (old)" : ""
        if range.lowerBound == range.upperBound {
            return "L\(range.lowerBound)\(suffix)"
        }
        return "L\(range.lowerBound)-\(range.upperBound)\(suffix)"
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            if let gapProblem, !gapProblem.isEmpty {
                HStack(spacing: 6) {
                    Image(systemName: "info.circle")
                        .font(.system(size: 10.5))
                        .foregroundStyle(ToolrollPalette.muted)
                        .accessibilityHidden(true)
                    Text(gapProblem)
                        .font(.system(size: 11))
                        .foregroundStyle(ToolrollPalette.muted)
                        .fixedSize(horizontal: false, vertical: true)
                    Spacer()
                }
                .padding(.horizontal, 12)
                .padding(.vertical, 6)
                .background(ToolrollPalette.raised)
            }

            if displayMode == .sideBySide {
                sideBySideList
            } else {
                unifiedList
            }
        }
    }

    private var unifiedList: some View {
        LazyVStack(alignment: .leading, spacing: 0) {
            ForEach(rows) { row in
                unifiedRowView(row)
                    .id(idPrefix + row.id)
            }
        }
    }

    private var sideBySideList: some View {
        LazyVStack(alignment: .leading, spacing: 0) {
            ForEach(sideBySideRows) { row in
                sideBySideRowView(row)
                    .id(idPrefix + row.id)
            }
        }
    }

    @ViewBuilder
    private func unifiedRowView(_ row: DiffRow) -> some View {
        switch row {
        case .header(_, let text):
            hunkHeaderRow(text)
        case .fold(let id, let hidden):
            foldRow(id: id, hidden: hidden)
        case .gap(let gap):
            gapRow(gap)
        case .line(let line):
            let selected = Self.isLine(line, inSelectedRange: selectedRange, quoteOld: quoteOld)
            let anchor = Self.isComposerAnchor(for: line, selectedRange: selectedRange, quoteOld: quoteOld)
            let saved = comments.saved(for: line)
            let queued = comments.queued(for: line)
            VStack(alignment: .leading, spacing: 0) {
                MacDiffLineCell(
                    line: line,
                    compact: compact,
                    isSelected: selected,
                    isCommenting: anchor,
                    hasNotes: !saved.isEmpty || !queued.isEmpty,
                    searchQuery: searchQuery,
                    isActiveSearchRow: activeMatchRowID == line.id,
                    onSelect: { shift in onSelectLine(line, line.kind == .deletion, shift) }
                )
                if anchor {
                    inlineComposer
                }
                commentRows(queued: queued, saved: saved)
            }
        }
    }

    @ViewBuilder
    private func sideBySideRowView(_ row: DiffSideBySideRow) -> some View {
        switch row {
        case .header(_, let text):
            hunkHeaderRow(text)
        case .fold(let id, let hidden):
            foldRow(id: id, hidden: hidden)
        case .gap(let gap):
            gapRow(gap)
        case .meta(let line):
            MacDiffLineCell(
                line: line,
                compact: compact,
                isSelected: false,
                isCommenting: false,
                hasNotes: false,
                searchQuery: searchQuery,
                isActiveSearchRow: activeMatchRowID == line.id,
                onSelect: { _ in }
            )
        case .pair(let id, let left, let right):
            let leftSelected = quoteOld && (left.map { Self.isLine($0, inSelectedRange: selectedRange, quoteOld: quoteOld) } ?? false)
            let rightSelected = !quoteOld && (right.map { Self.isLine($0, inSelectedRange: selectedRange, quoteOld: quoteOld) } ?? false)
            let leftAnchor = quoteOld && (left.map { Self.isComposerAnchor(for: $0, selectedRange: selectedRange, quoteOld: quoteOld) } ?? false)
            let rightAnchor = !quoteOld && (right.map { Self.isComposerAnchor(for: $0, selectedRange: selectedRange, quoteOld: quoteOld) } ?? false)
            let anchor = leftAnchor || rightAnchor
            let isSameContext = left != nil && left?.id == right?.id
            let saved = isSameContext
                ? (right.map { comments.saved(for: $0) } ?? [])
                : ((left.map { comments.saved(for: $0) } ?? []) + (right.map { comments.saved(for: $0) } ?? []))
            let queued = isSameContext
                ? (right.map { comments.queued(for: $0) } ?? [])
                : ((left.map { comments.queued(for: $0) } ?? []) + (right.map { comments.queued(for: $0) } ?? []))

            VStack(alignment: .leading, spacing: 0) {
                HStack(alignment: .top, spacing: 0) {
                    MacDiffLineCell(
                        line: left,
                        isOldColumn: true,
                        compact: compact,
                        isSelected: leftSelected,
                        isCommenting: leftAnchor,
                        hasNotes: left.map { !comments.saved(for: $0).isEmpty || !comments.queued(for: $0).isEmpty } ?? false,
                        searchQuery: searchQuery,
                        isActiveSearchRow: activeMatchRowID == id,
                        onSelect: { shift in
                            if let left { onSelectLine(left, true, shift) }
                        }
                    )
                    .frame(maxWidth: .infinity, alignment: .leading)

                    Rectangle()
                        .fill(ToolrollPalette.line)
                        .frame(width: 1)

                    MacDiffLineCell(
                        line: right,
                        isOldColumn: false,
                        compact: compact,
                        isSelected: rightSelected,
                        isCommenting: rightAnchor,
                        hasNotes: right.map { !comments.saved(for: $0).isEmpty || !comments.queued(for: $0).isEmpty } ?? false,
                        searchQuery: searchQuery,
                        isActiveSearchRow: activeMatchRowID == id,
                        onSelect: { shift in
                            if let right { onSelectLine(right, false, shift) }
                        }
                    )
                    .frame(maxWidth: .infinity, alignment: .leading)
                }

                if anchor {
                    inlineComposer
                }
                commentRows(queued: queued, saved: saved)
            }
        }
    }

    private func hunkHeaderRow(_ text: String) -> some View {
        Text(verbatim: text)
            .font(.system(size: compact ? 10 : 11, design: .monospaced))
            .foregroundStyle(ToolrollPalette.muted)
            .padding(.horizontal, 12)
            .padding(.vertical, 4)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(ToolrollPalette.raised)
    }

    private func foldRow(id: String, hidden: Int) -> some View {
        Button {
            onUnfold(id)
        } label: {
            HStack(spacing: 6) {
                Image(systemName: "arrow.up.and.down")
                    .font(.system(size: 9.5, weight: .semibold))
                    .accessibilityHidden(true)
                Text("Show \(hidden) unchanged \(hidden == 1 ? "line" : "lines")")
                    .font(.system(size: compact ? 10.5 : 11, weight: .medium))
                Spacer()
            }
            .foregroundStyle(ToolrollPalette.muted)
            .padding(.horizontal, 12)
            .padding(.vertical, 5)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(ToolrollPalette.raised.opacity(0.65))
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
    }

    @ViewBuilder
    private func gapRow(_ gap: DiffGap) -> some View {
        let isLoading = loadingGapIDs.contains(gap.id)
        let label = gap.hidden.map {
            $0 <= gap.count ? "Show \($0) unchanged \($0 == 1 ? "line" : "lines")" : "Show \(gap.count) of \($0) hidden lines"
        } ?? "Show \(gap.count) more lines"

        if let onExpandGap {
            Button {
                onExpandGap(gap)
            } label: {
                HStack(spacing: 6) {
                    if isLoading {
                        ProgressView().controlSize(.mini)
                    } else {
                        Image(systemName: "arrow.up.and.down")
                            .font(.system(size: 9.5, weight: .semibold))
                            .accessibilityHidden(true)
                    }
                    Text(isLoading ? "Loading context…" : label)
                        .font(.system(size: compact ? 10.5 : 11, weight: .medium))
                    Spacer()
                }
                .foregroundStyle(ToolrollPalette.muted)
                .padding(.horizontal, 12)
                .padding(.vertical, 5)
                .frame(maxWidth: .infinity, alignment: .leading)
                .background(ToolrollPalette.raised.opacity(0.65))
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .disabled(isLoading)
        } else if let hidden = gap.hidden {
            HStack(spacing: 6) {
                Text("\(hidden) unchanged \(hidden == 1 ? "line" : "lines")")
                    .font(.system(size: compact ? 10.5 : 11))
                    .foregroundStyle(ToolrollPalette.muted)
                Spacer()
            }
            .padding(.horizontal, 12)
            .padding(.vertical, 4)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(ToolrollPalette.raised.opacity(0.5))
        }
    }

    private var inlineComposer: some View {
        MacDiffInlineComposer(
            rangeLabel: activeRangeLabel ?? "Line",
            draft: $commentDraft,
            canSaveInline: canSaveInline,
            primaryQueueButton: primaryQueueButton,
            canQuoteSelection: canQuoteSelection,
            selectionWarning: selectionWarning,
            onQuote: onQuote,
            onQueue: { onQueueComment(commentDraft) },
            onSave: onSaveComment.map { save in { save(commentDraft) } },
            onCancel: onCancelComment
        )
    }

    @ViewBuilder
    private func commentRows(queued: [InlineDiffComment], saved: [InlineDiffComment]) -> some View {
        ForEach(queued) { note in
            HStack(spacing: 6) {
                Image(systemName: "clock.badge.checkmark")
                    .font(.system(size: 9.5))
                    .foregroundStyle(ToolrollPalette.tint)
                    .accessibilityHidden(true)
                Text("Queued L\(note.lineRangeLabel)\(note.old ? " (old)" : ""): \(note.text)")
                    .font(.system(size: 11.5))
                    .foregroundStyle(ToolrollPalette.ink)
                    .fixedSize(horizontal: false, vertical: true)
                Spacer()
                Button {
                    onRemoveQueued(note.id)
                } label: {
                    Image(systemName: "xmark")
                        .font(.system(size: 9, weight: .semibold))
                        .foregroundStyle(ToolrollPalette.muted)
                        .frame(width: 18, height: 18)
                }
                .buttonStyle(.plain)
                .accessibilityLabel("Remove queued comment")
            }
            .padding(.horizontal, 14)
            .padding(.vertical, 5)
            .background(ToolrollPalette.tintSoft)
        }

        ForEach(saved) { note in
            HStack(spacing: 6) {
                Image(systemName: "text.bubble.fill")
                    .font(.system(size: 9.5))
                    .foregroundStyle(ToolrollPalette.tint)
                    .accessibilityHidden(true)
                Text("L\(note.lineRangeLabel)\(note.old ? " (old)" : ""): \(note.text)")
                    .font(.system(size: 11.5))
                    .foregroundStyle(ToolrollPalette.ink)
                    .fixedSize(horizontal: false, vertical: true)
                Spacer()
            }
            .padding(.horizontal, 14)
            .padding(.vertical, 5)
            .background(ToolrollPalette.raised)
        }
    }
}

private struct MacDiffInlineComposer: View {
    let rangeLabel: String
    @Binding var draft: String
    let canSaveInline: Bool
    let primaryQueueButton: Bool
    let canQuoteSelection: Bool
    let selectionWarning: String?
    let onQuote: () -> Void
    let onQueue: () -> Void
    let onSave: (() -> Void)?
    let onCancel: () -> Void
    @FocusState private var fieldFocused: Bool

    private var hasText: Bool {
        !draft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            if let selectionWarning, !selectionWarning.isEmpty {
                Text(selectionWarning)
                    .font(.caption)
                    .foregroundStyle(ToolrollPalette.muted)
            }

            HStack(spacing: 6) {
                Text(rangeLabel)
                    .font(.system(size: 10.5, weight: .semibold, design: .monospaced))
                    .foregroundStyle(ToolrollPalette.tint)

                TextField(canSaveInline ? "Add review note…" : "Comment…", text: $draft)
                    .textFieldStyle(.plain)
                    .font(.system(size: 11.5))
                    .foregroundStyle(ToolrollPalette.ink)
                    .focused($fieldFocused)
                    .accessibilityLabel("Review comment for \(rangeLabel)")
                    .padding(.horizontal, 8)
                    .padding(.vertical, 5)
                    .background(ToolrollPalette.field, in: RoundedRectangle(cornerRadius: DesignTokens.radiusSm, style: .continuous))
                    .onSubmit {
                        guard hasText, canQuoteSelection else { return }
                        onQueue()
                    }

            }
            HStack(spacing: 6) {
                if canQuoteSelection {
                    Button("Quote", action: onQuote)
                        .buttonStyle(KitButtonStyle(.ghost, compact: true))
                        .keyboardShortcut("'", modifiers: [.command])
                        .help("Quote selected lines in message (⌘')")
                }

                Button(canSaveInline ? "Queue" : "Add", action: onQueue)
                    .buttonStyle(KitButtonStyle(primaryQueueButton ? .primary : .ghost, compact: true))
                    .disabled(!hasText || !canQuoteSelection)

                if canSaveInline, let onSave {
                    Button("Save note", action: onSave)
                        .buttonStyle(KitButtonStyle(.ghost, compact: true))
                        .disabled(!hasText || !canQuoteSelection)
                }

                Button("Cancel", action: onCancel)
                    .buttonStyle(.plain)
                    .font(.system(size: 11))
                    .foregroundStyle(ToolrollPalette.muted)
                    .keyboardShortcut(fieldFocused ? .cancelAction : nil)
            }
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 8)
        .background(ToolrollPalette.raised)
        .onAppear {
            fieldFocused = true
        }
    }
}

private struct MacDiffLineCell: View {
    @State private var attributed = AttributedLine()
    @Environment(\.colorScheme) private var scheme
    let line: DiffRowLine?
    var isOldColumn: Bool? = nil
    let compact: Bool
    let isSelected: Bool
    let isCommenting: Bool
    let hasNotes: Bool
    let searchQuery: String
    let isActiveSearchRow: Bool
    let onSelect: (Bool) -> Void

    @State private var isHovered: Bool = false

    var body: some View {
        if let line {
            let isAdd = line.kind == .addition
            let isDel = line.kind == .deletion
            let prefix = isAdd ? "+" : (isDel ? "−" : " ")
            let lineNum = line.targetLine(forOldSide: isOldColumn ?? isDel)
            let side = isOldColumn == true || isDel ? "old " : ""
            let rowBg: Color = isSelected
                ? ToolrollPalette.tintSoft
                : (isAdd
                    ? DesignTokens.diffAddedFill
                    : (isDel ? DesignTokens.diffRemovedFill : (isHovered ? ToolrollPalette.raised.opacity(0.45) : .clear)))
            let stripeColor: Color = isSelected
                ? ToolrollPalette.tint
                : (isAdd ? DesignTokens.diffAdded : (isDel ? DesignTokens.diffRemoved : .clear))
            let signFg = ToolrollPalette.ink

            HStack(alignment: .top, spacing: 0) {
                Rectangle()
                    .fill(stripeColor)
                    .frame(width: 2.5)

                if let ln = lineNum {
                    Button {
                        onSelect(NSEvent.modifierFlags.contains(.shift))
                    } label: {
                        Image(systemName: hasNotes ? "text.bubble.fill" : "plus")
                            .font(.system(size: 8.5, weight: .bold))
                            .foregroundStyle(isCommenting || isSelected || hasNotes ? ToolrollPalette.tint : ToolrollPalette.ink)
                            .frame(width: 20, height: 20)
                            .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .opacity(isHovered || isCommenting || isSelected || hasNotes ? 1 : 0.65)
                    .help("Comment on line \(ln) (Shift-click to select range)")
                    .accessibilityLabel("Comment on \(side)line \(ln)")
                    .padding(.leading, 3)
                } else {
                    Color.clear
                        .frame(width: 20, height: 20)
                        .padding(.leading, 3)
                }

                if isOldColumn != false { lineNumber(line.oldLine) }
                if isOldColumn != true { lineNumber(line.newLine) }

                Text(prefix)
                    .font(.system(size: compact ? 10.5 : 11.5, weight: (isAdd || isDel) ? .bold : .regular, design: .monospaced))
                    .foregroundStyle(signFg)
                    .frame(width: 13, alignment: .center)
                    .padding(.leading, 3)
                    .accessibilityHidden(true)

                Text(attributed.text(line, query: searchQuery, active: isActiveSearchRow, scheme: scheme))
                    .font(DesignTokens.typeTerminal)
                    .fixedSize(horizontal: false, vertical: true)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .textSelection(.enabled)
                    .accessibilityLabel(isOldColumn == true && line.kind == .context
                        ? "Old line \(line.oldLine ?? 0): \(line.text)" : MacDiffCodeView.accessibilitySummary(for: line))
            }
            .padding(.trailing, 8)
            .padding(.vertical, compact ? 1.5 : 2)
            .frame(maxWidth: .infinity, minHeight: compact ? 18 : 20, alignment: .topLeading)
            .background(rowBg)
            .onHover { isHovered = $0 }
        } else {
            Color.clear
                .frame(maxWidth: .infinity, minHeight: compact ? 18 : 20)
                .background(ToolrollPalette.raised.opacity(0.28))
        }
    }

    private func lineNumber(_ number: Int?) -> some View {
        Text(number.map(String.init) ?? "")
            .font(DesignTokens.typeMono)
            .foregroundStyle(ToolrollPalette.muted)
            .frame(minWidth: compact ? 28 : 34, alignment: .trailing)
            .accessibilityHidden(true)
    }
}
