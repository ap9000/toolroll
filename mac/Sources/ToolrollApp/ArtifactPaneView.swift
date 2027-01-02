import AppKit
import SwiftUI
import ToolrollCore
import ToolrollSharedUI
import struct ToolrollShared.CanvasPageTable
import struct ToolrollShared.PageCitations

public struct WorkbenchArtifact: Identifiable, Equatable, Sendable {
    public let id: String
    public let title: String
    public let subtitle: String
    public let markdown: String
    public let filePath: String?
    public let isPinnedVirtual: Bool

    public init(
        id: String,
        title: String,
        subtitle: String,
        markdown: String,
        filePath: String? = nil,
        isPinnedVirtual: Bool = false
    ) {
        self.id = id
        self.title = title
        self.subtitle = subtitle
        self.markdown = markdown
        self.filePath = filePath
        self.isPinnedVirtual = isPinnedVirtual
    }
}

struct ArtifactPaneView: View {
    @Bindable var store: WorkbenchStore
    var embeddedInCard: Bool = false
    @State private var copiedId: String? = nil

    private var activeArtifact: WorkbenchArtifact? {
        if let activeId = store.activeArtifactId,
           let match = store.openArtifacts.first(where: { $0.id == activeId }) {
            return match
        }
        return store.openArtifacts.first
    }

    var body: some View {
        Group {
            if embeddedInCard {
                artifactBody
            } else {
                ThreadPaneCard(
                    symbol: activeArtifact?.filePath != nil ? "doc.text" : "doc.richtext",
                    name: activeArtifact?.title ?? "Document",
                    folder: activeArtifact?.subtitle ?? store.activeProject ?? store.selectedProject,
                    isFocused: true,
                    canClose: true,
                    onClose: { store.isInspectorVisible = false }
                ) {
                    artifactBody
                }
                .padding(PaneSplitCanvasView<EmptyView>.paneGap)
                .background(ToolrollPalette.ground)
            }
        }
        .onAppear {
            store.syncTaskArtifacts()
        }
        .onChange(of: store.selectedTaskId) { _, _ in
            store.syncTaskArtifacts()
        }
    }

    private var artifactBody: some View {
        VStack(spacing: 0) {
            if store.openArtifacts.count > 1 || (activeArtifact == nil && !store.openArtifacts.isEmpty) {
                artifactTabStrip
                HairlineDivider()
            }

            if let doc = activeArtifact {
                HStack(spacing: 8) {
                    Text(doc.subtitle)
                        .font(.system(size: 11, design: .monospaced))
                        .foregroundStyle(ToolrollPalette.muted)
                        .lineLimit(1)
                        .truncationMode(.middle)

                    Spacer()

                    if store.openArtifacts.count <= 1 {
                        openDocumentMenu
                    }

                    Button {
                        NSPasteboard.general.clearContents()
                        NSPasteboard.general.setString(doc.markdown, forType: .string)
                        copiedId = doc.id
                        Task {
                            try? await Task.sleep(for: .seconds(1.5))
                            if copiedId == doc.id { copiedId = nil }
                        }
                    } label: {
                        HStack(spacing: 4) {
                            Image(systemName: copiedId == doc.id ? "checkmark" : "doc.on.doc")
                                .font(.system(size: 10.5))
                            Text(copiedId == doc.id ? "Copied" : "Copy")
                                .font(.system(size: 10.5, weight: .medium))
                        }
                        .foregroundStyle(copiedId == doc.id ? ToolrollPalette.success : ToolrollPalette.muted)
                        .padding(.horizontal, 6)
                        .padding(.vertical, 3)
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .help("Copy Markdown")

                    if let filePath = doc.filePath {
                        Button {
                            store.reloadArtifactFile(id: doc.id)
                        } label: {
                            Image(systemName: "arrow.clockwise")
                                .font(.system(size: 10.5))
                        }
                        .buttonStyle(ToolrollIconButtonStyle(size: 22))
                        .help("Reload file from disk")
                        .accessibilityLabel("Reload file")

                        Button {
                            NSWorkspace.shared.open(URL(fileURLWithPath: filePath))
                        } label: {
                            Image(systemName: "arrow.up.right.square")
                                .font(.system(size: 11))
                        }
                        .buttonStyle(ToolrollIconButtonStyle(size: 22))
                        .help("Open in external editor")
                        .accessibilityLabel("Open in external editor")
                    }
                }
                .padding(.horizontal, 14)
                .padding(.vertical, 7)
                .background(ToolrollPalette.paper)

                HairlineDivider()

                ScrollView {
                    NativeMarkdownView(markdown: doc.markdown)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .padding(.horizontal, 20)
                        .padding(.vertical, 18)
                }
                .textSelection(.enabled)
            } else {
                emptyArtifactState
            }
        }
        .background(ToolrollPalette.paper)
    }

    private var openDocumentMenu: some View {
        Menu {
            let projectDocs = store.discoverProjectMarkdownFiles()
            if !projectDocs.isEmpty {
                Section("Project docs") {
                    ForEach(projectDocs, id: \.path) { docURL in
                        Button(docURL.lastPathComponent) {
                            store.openMarkdownArtifact(path: docURL.path)
                        }
                    }
                }
                Divider()
            }
            Button("Open Markdown file…") {
                store.pickAndOpenMarkdownArtifact()
            }
        } label: {
            Image(systemName: "plus")
                .font(.system(size: 11, weight: .semibold))
                .foregroundStyle(ToolrollPalette.muted)
                .frame(width: 24, height: 22)
                .toolrollHoverSurface(cornerRadius: DesignTokens.radiusSm)
        }
        .menuStyle(.borderlessButton)
        .menuIndicator(.hidden)
        .fixedSize()
        .help("Open project doc or Markdown file")
        .accessibilityLabel("Open document")
    }

    private var artifactTabStrip: some View {
        HStack(spacing: 4) {
            ScrollView(.horizontal, showsIndicators: false) {
                HStack(spacing: 4) {
                    ForEach(store.openArtifacts) { doc in
                        let active = doc.id == activeArtifact?.id
                        HStack(spacing: 5) {
                            Button {
                                store.activeArtifactId = doc.id
                            } label: {
                                HStack(spacing: 5) {
                                    Image(systemName: doc.filePath != nil ? "doc.text" : "doc.richtext")
                                        .font(.system(size: 10))
                                    Text(doc.title)
                                        .font(.system(size: 11, weight: active ? .semibold : .regular))
                                        .lineLimit(1)
                                }
                                .foregroundStyle(active ? ToolrollPalette.ink : ToolrollPalette.muted)
                                .padding(.vertical, 4)
                                .contentShape(Rectangle())
                            }
                            .buttonStyle(.plain)

                            if !doc.isPinnedVirtual || store.openArtifacts.count > 1 {
                                Button {
                                    store.closeArtifact(id: doc.id)
                                } label: {
                                    Image(systemName: "xmark")
                                        .font(.system(size: 8.5, weight: .semibold))
                                        .foregroundStyle(ToolrollPalette.secondary(0.75))
                                        .frame(width: 14, height: 14)
                                        .contentShape(Rectangle())
                                }
                                .buttonStyle(.plain)
                                .accessibilityLabel("Close \(doc.title)")
                            }
                        }
                        .padding(.horizontal, 8)
                        .background(active ? ToolrollPalette.paper : Color.clear, in: RoundedRectangle(cornerRadius: DesignTokens.radiusSm, style: .continuous))
                    }
                }
            }

            openDocumentMenu
        }
        .padding(.horizontal, 10)
        .padding(.vertical, 6)
        .background(ToolrollPalette.raised)
    }

    private var emptyArtifactState: some View {
        ContentUnavailableView {
            Label("No document open", systemImage: "doc.richtext")
        } description: {
            Text("Select a task to read its plan or result.")
        } actions: {
            let projectDocs = store.discoverProjectMarkdownFiles()
            if projectDocs.isEmpty {
                Button("Open Markdown file…") { store.pickAndOpenMarkdownArtifact() }
            } else {
                Menu("Open document") {
                    Section("Project docs") {
                        ForEach(projectDocs, id: \.path) { docURL in
                            Button(docURL.lastPathComponent) {
                                store.openMarkdownArtifact(path: docURL.path)
                            }
                        }
                    }
                    Divider()
                    Button("Open Markdown file…") { store.pickAndOpenMarkdownArtifact() }
                }
                .fixedSize()
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
    }
}

final class ParsedMarkdown {
    private var source = ""
    private var page = false
    private var interactive = true
    private var streaming = false
    private var output: [MarkdownBlock] = []
    var currentStream: [MarkdownBlock]? { streaming ? output : nil }
    private var frozen = 0
    private var offset = 0
    private var attributed: [String: AttributedString] = [:]
    private var tailKeys = Set<String>()
    private(set) var lastParse = ContinuousClock.now
    private(set) var parsedBytes = 0

    func inline(_ raw: String) -> AttributedString {
        if let value = attributed[raw] { return value }
        let value = (try? AttributedString(markdown: raw, options: .init(interpretedSyntax: .inlineOnlyPreservingWhitespace))) ?? AttributedString(raw)
        attributed[raw] = value
        return value
    }

    func blocks(for text: String, page: Bool = false, interactive: Bool = true, streaming: Bool = false) -> [MarkdownBlock] {
        let sameMode = self.streaming == streaming && self.page == page && self.interactive == interactive
        if sameMode, source.utf8.elementsEqual(text.utf8) { return output }
        let incremental = sameMode && streaming && !page && text.utf8.starts(with: source.utf8)
        if !incremental {
            frozen = 0
            offset = 0
            attributed.removeAll(keepingCapacity: true)
        }
        for key in tailKeys { attributed[key] = nil }
        tailKeys.removeAll(keepingCapacity: true)
        self.page = page
        self.interactive = interactive
        self.streaming = streaming
        source = text
        let tail = offset == 0 ? text : String(decoding: text.utf8.dropFirst(offset), as: UTF8.self)
        parsedBytes += tail.utf8.count
        let parsed = MarkdownBlockParser.parse(tail, page: page, interactive: interactive)
        output.removeLast(output.count - frozen)
        output.append(contentsOf: parsed.blocks)
        if streaming && !page {
            for (index, block) in parsed.blocks.enumerated() {
                for raw in block.inlineSources where attributed[raw] == nil {
                    _ = inline(raw)
                    if index >= parsed.completed { tailKeys.insert(raw) }
                }
            }
            frozen += parsed.completed
            offset += parsed.bytes
        }
        lastParse = .now
        return output
    }
}

struct NativeMarkdownView: View {
    let markdown: String
    var compact: Bool = false
    var bodyFontSize: CGFloat = 13
    var blockSpacing: CGFloat?
    var canvasPage = false
    var renderingImage = false
    var citations: PageCitations?

    var streaming = false
    @State private var parsed = ParsedMarkdown()
    @State private var frame: [MarkdownBlock]?

    private var blocks: [MarkdownBlock] {
        if streaming, let frame = frame ?? parsed.currentStream { return frame }
        return parsed.blocks(for: markdown, page: canvasPage, interactive: !renderingImage, streaming: streaming)
    }

    var body: some View {
        VStack(alignment: .leading, spacing: blockSpacing ?? (compact ? 9 : 14)) {
            ForEach(Array(blocks.enumerated()), id: \.offset) { _, block in
                switch block {
                case .heading(let level, let text):
                    VStack(alignment: .leading, spacing: compact ? 3 : 6) {
                        inlineText(text)
                            .font(headingFont(level))
                            .tracking(-0.2)
                            .foregroundStyle(ToolrollPalette.ink)
                            .padding(.top, level == 1 ? (compact ? 2 : 2) : (compact ? 4 : 8))
                        if level == 2 && !compact {
                            HairlineDivider()
                        }
                    }

                case .paragraph(let text):
                    inlineText(text)
                        .font(.system(size: bodyFontSize))
                        .foregroundStyle(ToolrollPalette.ink.opacity(0.92))
                        .lineSpacing(compact ? 3 : 4)
                        .textSelection(.enabled)
                        .fixedSize(horizontal: false, vertical: true)

                case .callout(let text):
                    HStack(alignment: .top, spacing: 0) {
                        Rectangle()
                            .fill(ToolrollPalette.muted.opacity(0.55))
                            .frame(width: 2.5)
                        inlineText(text)
                            .font(.system(size: max(12, bodyFontSize - 0.5)))
                            .foregroundStyle(ToolrollPalette.ink.opacity(0.88))
                            .lineSpacing(3.5)
                            .textSelection(.enabled)
                            .padding(.horizontal, 11)
                            .padding(.vertical, compact ? 7 : 10)
                            .frame(maxWidth: .infinity, alignment: .leading)
                    }
                    .background(ToolrollPalette.raised, in: RoundedRectangle(cornerRadius: 6, style: .continuous))
                    .overlay {
                        if !canvasPage { RoundedRectangle(cornerRadius: 6, style: .continuous).strokeBorder(ToolrollPalette.line, lineWidth: 1) }
                    }

                case .codeBlock(let lang, let code):
                    if renderingImage {
                        Text(verbatim: code).font(.body.monospaced()).fixedSize(horizontal: false, vertical: true)
                    } else {
                        MarkdownCodeBlockView(language: lang, code: code, canvasPage: canvasPage)
                    }

                case .pageTable(let table):
                    CanvasPageTableView(table) { CanvasPageMarkdown.inline($0, citations: citations) }.id(table)

                case .table(let headers, let rows):
                    if renderingImage {
                        ForEach(Array(([headers] + rows).enumerated()), id: \.offset) { _, row in
                            inlineText(row.joined(separator: "   |   ")).fixedSize(horizontal: false, vertical: true)
                        }
                    } else {
                        MarkdownTableView(headers: headers, rows: rows, canvasPage: canvasPage, citations: citations, parsed: parsed)
                    }

                case .list(let ordered, let items):
                    VStack(alignment: .leading, spacing: compact ? 4.5 : 6) {
                        ForEach(Array(items.enumerated()), id: \.offset) { idx, item in
                            HStack(alignment: .firstTextBaseline, spacing: 7) {
                                Text(ordered ? "\(idx + 1)." : "•")
                                    .font(.system(size: 12, weight: .semibold, design: ordered ? .monospaced : .default))
                                    .foregroundStyle(ToolrollPalette.muted)
                                    .frame(minWidth: ordered ? 18 : 9, alignment: .trailing)
                                inlineText(item)
                                    .font(.system(size: bodyFontSize))
                                    .foregroundStyle(ToolrollPalette.ink.opacity(0.92))
                                    .lineSpacing(3)
                                    .textSelection(.enabled)
                                    .fixedSize(horizontal: false, vertical: true)
                            }
                        }
                    }

                case .divider:
                    HairlineDivider()
                        .padding(.vertical, compact ? 2 : 4)
                }
            }
        }
        .task(id: streaming ? markdown : nil) {
            guard streaming else { frame = nil; return }
            let deadline = parsed.lastParse + .milliseconds(40)
            if ContinuousClock.now < deadline { try? await Task.sleep(until: deadline, clock: .continuous) }
            guard !Task.isCancelled else { return }
            frame = parsed.blocks(for: markdown, page: canvasPage, interactive: !renderingImage, streaming: true)
        }
    }

    private func headingFont(_ level: Int) -> Font {
        if compact {
            switch level {
            case 1: return .system(size: 16.5, weight: .semibold)
            case 2: return .system(size: 14.5, weight: .semibold)
            case 3: return .system(size: 13.5, weight: .semibold)
            default: return .system(size: 13, weight: .semibold)
            }
        }
        switch level {
        case 1: return .system(size: 19, weight: .bold)
        case 2: return .system(size: 15, weight: .semibold)
        case 3: return .system(size: 13.5, weight: .semibold)
        default: return .system(size: 12.5, weight: .semibold)
        }
    }

    private func inlineText(_ raw: String) -> Text {
        if var attr = canvasPage ? CanvasPageMarkdown.inline(raw, citations: citations) : Optional(parsed.inline(raw)) {
            var composed = Text("")
            var hasInlineIcon = false
            for run in attr.runs {
                let isCode = run.inlinePresentationIntent?.contains(.code) == true
                if isCode {
                    attr[run.range].font = .system(size: max(11.5, bodyFontSize - 1), design: .monospaced)
                    attr[run.range].backgroundColor = Color.white.opacity(0.08)
                }
                let runText = String(attr[run.range].characters)
                var prefix: Text?
                if !renderingImage {
                    if let link = run.link {
                        let target = link.isFileURL ? link.path : runText
                        prefix = FileTypeIcon.inlinePrefix(for: target, size: max(12, bodyFontSize - 0.5))
                    } else if isCode && FileTypeDescriptor.looksLikeFileReference(runText) {
                        prefix = FileTypeIcon.inlinePrefix(for: runText, size: max(12, bodyFontSize - 1))
                    }
                }
                if let prefix {
                    hasInlineIcon = true
                    composed = composed + prefix + Text(AttributedString(attr[run.range]))
                } else {
                    composed = composed + Text(AttributedString(attr[run.range]))
                }
            }
            return hasInlineIcon ? composed : Text(attr)
        }
        return Text(raw)
    }
}

private struct MarkdownCodeBlockView: View {
    let language: String?
    let code: String
    let canvasPage: Bool
    @State private var copied = false

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            HStack {
                Text((language?.isEmpty == false ? language! : "code").lowercased())
                    .font(.system(size: 10, weight: .semibold, design: .monospaced))
                    .foregroundStyle(ToolrollPalette.muted)
                Spacer()
                Button {
                    NSPasteboard.general.clearContents()
                    NSPasteboard.general.setString(code, forType: .string)
                    copied = true
                    Task {
                        try? await Task.sleep(for: .seconds(1.3))
                        copied = false
                    }
                } label: {
                    Text(copied ? "Copied" : "Copy")
                        .font(.system(size: 10, weight: .medium))
                        .foregroundStyle(copied ? ToolrollPalette.success : ToolrollPalette.muted)
                        .padding(.horizontal, 6)
                        .padding(.vertical, 2)
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
            }
            .padding(.horizontal, 10)
            .padding(.vertical, 6)
            .background(ToolrollPalette.raised)

            HairlineDivider()

            ScrollView(.horizontal, showsIndicators: false) {
                Text(code)
                    .font(.system(size: 11.5, design: .monospaced))
                    .foregroundStyle(ToolrollPalette.ink)
                    .padding(10)
                    .frame(maxWidth: .infinity, alignment: .leading)
            }
        }
        .background(ToolrollPalette.codeBg, in: RoundedRectangle(cornerRadius: 6, style: .continuous))
        .overlay {
            if !canvasPage { RoundedRectangle(cornerRadius: 6, style: .continuous).strokeBorder(ToolrollPalette.line, lineWidth: 1) }
        }
    }
}

private struct MarkdownTableView: View {
    let headers: [String]
    let rows: [[String]]
    let canvasPage: Bool
    let citations: PageCitations?
    let parsed: ParsedMarkdown

    var body: some View {
        let colCount = max(headers.count, rows.map(\.count).max() ?? 0)
        ScrollView(.horizontal, showsIndicators: true) {
            VStack(alignment: .leading, spacing: 0) {
                HStack(alignment: .top, spacing: 0) {
                    ForEach(0..<colCount, id: \.self) { c in
                        let cellText = c < headers.count ? headers[c] : ""
                        inlineCell(cellText, bold: true)
                            .frame(minWidth: c == 0 ? 120 : 140, maxWidth: 240, alignment: .leading)
                            .padding(.horizontal, 10)
                            .padding(.vertical, 8)
                        if c + 1 < colCount {
                            Rectangle().fill(ToolrollPalette.line).frame(width: 1)
                        }
                    }
                }
                .background(ToolrollPalette.raised)

                ForEach(Array(rows.enumerated()), id: \.offset) { rIdx, row in
                    HairlineDivider()
                    HStack(alignment: .top, spacing: 0) {
                        ForEach(0..<colCount, id: \.self) { c in
                            let cellText = c < row.count ? row[c] : ""
                            inlineCell(cellText, bold: false)
                                .frame(minWidth: c == 0 ? 120 : 140, maxWidth: 240, alignment: .leading)
                                .padding(.horizontal, 10)
                                .padding(.vertical, 8)
                            if c + 1 < colCount {
                                Rectangle().fill(ToolrollPalette.line).frame(width: 1)
                            }
                        }
                    }
                    .background(rIdx % 2 == 1 ? ToolrollPalette.raised.opacity(0.35) : Color.clear)
                }
            }
            .background(ToolrollPalette.paper)
            .clipShape(RoundedRectangle(cornerRadius: 6, style: .continuous))
            .overlay {
                if !canvasPage { RoundedRectangle(cornerRadius: 6, style: .continuous).strokeBorder(ToolrollPalette.line, lineWidth: 1) }
            }
        }
    }

    private func inlineCell(_ raw: String, bold: Bool) -> some View {
        let base: Text
        if let attr = canvasPage ? CanvasPageMarkdown.inline(raw, citations: citations) : Optional(parsed.inline(raw)) {
            base = Text(attr)
        } else {
            base = Text(raw)
        }
        return base
            .font(.system(size: 11.5, weight: bold ? .semibold : .regular))
            .foregroundStyle(bold ? ToolrollPalette.ink : ToolrollPalette.ink.opacity(0.9))
            .lineSpacing(2.5)
            .fixedSize(horizontal: false, vertical: true)
    }
}

enum MarkdownBlock: Equatable {
    case heading(level: Int, text: String)
    case paragraph(String)
    case callout(String)
    case codeBlock(language: String?, code: String)
    case pageTable(CanvasPageTable)
    case table(headers: [String], rows: [[String]])
    case list(ordered: Bool, items: [String])
    case divider

    var inlineSources: [String] {
        switch self {
        case .paragraph(let raw), .callout(let raw), .heading(_, let raw): [raw]
        case .list(_, let items): items
        case .table(let header, let rows): header + rows.flatMap { $0 }
        default: []
        }
    }
}

private enum MarkdownBlockParser {
    static func parse(_ source: String, page: Bool, interactive: Bool) -> (blocks: [MarkdownBlock], completed: Int, bytes: Int) {
        let lines = source.split(omittingEmptySubsequences: false, whereSeparator: { $0 == "\n" || $0 == "\r\n" }).map(String.init)
        var completed = 0
        var boundary = 0
        var blocks: [MarkdownBlock] = []
        var i = 0

        while i < lines.count {
            let line = lines[i]
            let trimmed = line.trimmingCharacters(in: .whitespaces)

            if trimmed.isEmpty {
                if i + 1 < lines.count {
                    completed = blocks.count
                    boundary = i + 1
                }
                i += 1
                continue
            }

            let fence = page ? PageCitations.Fence(line) : nil
            if page ? fence != nil : trimmed.hasPrefix("```") {
                let lang = fence?.info ?? String(trimmed.dropFirst(3)).trimmingCharacters(in: .whitespaces)
                i += 1
                var codeLines: [String] = []
                while i < lines.count {
                    if let fence {
                        if PageCitations.Fence(lines[i])?.closes(fence) == true { break }
                    } else if lines[i].trimmingCharacters(in: .whitespaces).hasPrefix("```") { break }
                    codeLines.append(lines[i])
                    i += 1
                }
                if i < lines.count { i += 1 }
                blocks.append(.codeBlock(language: lang.isEmpty ? nil : lang, code: codeLines.joined(separator: "\n")))
                continue
            }

            if trimmed == "---" || trimmed == "***" || trimmed == "___" {
                blocks.append(.divider)
                i += 1
                continue
            }

            if trimmed.hasPrefix("#") {
                let hashes = trimmed.prefix { $0 == "#" }
                if hashes.count <= 4, trimmed.dropFirst(hashes.count).first == " " {
                    let text = String(trimmed.dropFirst(hashes.count + 1)).trimmingCharacters(in: .whitespaces)
                    blocks.append(.heading(level: hashes.count, text: text))
                    i += 1
                    continue
                }
            }

            if trimmed.hasPrefix(">") {
                var quoteLines: [String] = []
                while i < lines.count {
                    let t = lines[i].trimmingCharacters(in: .whitespaces)
                    if t.hasPrefix(">") {
                        let stripped = String(t.dropFirst()).trimmingCharacters(in: .whitespaces)
                        quoteLines.append(stripped)
                        i += 1
                    } else {
                        break
                    }
                }
                blocks.append(.callout(quoteLines.joined(separator: "\n")))
                continue
            }

            if page, interactive, let table = CanvasPageTable.read(lines, at: i) {
                blocks.append(.pageTable(table))
                i += table.rows.count + 2
                continue
            }
            if trimmed.contains("|"), i + 1 < lines.count {
                let nextTrim = lines[i + 1].trimmingCharacters(in: .whitespaces)
                if nextTrim.contains("|") && nextTrim.contains("---") {
                    let headers = splitTableRow(trimmed)
                    i += 2
                    var rows: [[String]] = []
                    while i < lines.count {
                        let rt = lines[i].trimmingCharacters(in: .whitespaces)
                        if rt.contains("|") && !rt.isEmpty {
                            rows.append(splitTableRow(rt))
                            i += 1
                        } else {
                            break
                        }
                    }
                    blocks.append(.table(headers: headers, rows: rows))
                    continue
                }
            }

            if trimmed.hasPrefix("- ") || trimmed.hasPrefix("* ") {
                var items: [String] = []
                while i < lines.count {
                    let t = lines[i].trimmingCharacters(in: .whitespaces)
                    if t.hasPrefix("- ") || t.hasPrefix("* ") {
                        items.append(String(t.dropFirst(2)))
                        i += 1
                    } else {
                        break
                    }
                }
                blocks.append(.list(ordered: false, items: items))
                continue
            }

            if let dotRange = trimmed.range(of: #"^\d+\.\s+"#, options: .regularExpression) {
                var items: [String] = []
                while i < lines.count {
                    let t = lines[i].trimmingCharacters(in: .whitespaces)
                    if let r = t.range(of: #"^\d+\.\s+"#, options: .regularExpression) {
                        items.append(String(t[r.upperBound...]))
                        i += 1
                    } else {
                        break
                    }
                }
                _ = dotRange
                blocks.append(.list(ordered: true, items: items))
                continue
            }

            var paraLines: [String] = []
            while i < lines.count {
                let t = lines[i].trimmingCharacters(in: .whitespaces)
                let startsCode = page ? PageCitations.Fence(lines[i]) != nil : t.hasPrefix("```")
                if t.isEmpty || t.hasPrefix("#") || startsCode || t.hasPrefix(">") || t.hasPrefix("- ") || t.hasPrefix("* ") || t == "---" {
                    break
                }
                if t.contains("|"), i + 1 < lines.count, lines[i + 1].contains("---") {
                    break
                }
                paraLines.append(t)
                i += 1
            }
            if !paraLines.isEmpty {
                blocks.append(.paragraph(paraLines.joined(separator: " ")))
            } else {
                i += 1
            }
        }

        var bytes = 0
        if boundary > 0 {
            for byte in source.utf8 {
                bytes += 1
                if byte == 10 { boundary -= 1 }
                if boundary == 0 { break }
            }
        }
        return (blocks, completed, bytes)
    }

    private static func splitTableRow(_ line: String) -> [String] {
        var s = line.trimmingCharacters(in: .whitespaces)
        if s.hasPrefix("|") { s = String(s.dropFirst()) }
        if s.hasSuffix("|") { s = String(s.dropLast()) }
        return s.components(separatedBy: "|").map { $0.trimmingCharacters(in: .whitespaces) }
    }
}
