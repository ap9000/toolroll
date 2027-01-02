import SwiftUI
import ToolrollCompanionCore
import ToolrollSharedUI

/// Colours for code in a diff: muted, in both schemes, so changes (the green and vermilion fills) still lead.
private struct DiffCodeColors: Sendable {
    let palette: ThemeColors

    private func color(_ kind: SyntaxKind) -> Color {
        switch kind {
        case .keyword: return palette.syntaxKeyword
        case .string: return palette.syntaxString
        case .number: return palette.syntaxNumber
        case .type: return palette.syntaxFunction
        case .comment: return palette.syntaxComment
        }
    }

    /// A line as styled text: its syntax colours, then its changed words on a stronger fill.
    func styled(_ line: DiffRowLine) -> AttributedString {
        let raw = line.text.isEmpty ? " " : line.text
        let text = raw.replacingOccurrences(of: "\t", with: "    ")
        var out = AttributedString(text)
        out.foregroundColor = line.kind == .meta ? ToolrollTheme.muted : ToolrollTheme.ink
        let units = text.utf16
        // Highlight offsets refer to the original UTF-16, even after tabs expand.
        var offsets = [Int]()
        if text != raw {
            offsets.append(0)
            var position = 0
            for unit in raw.utf16 {
                position += unit == 9 ? 4 : 1
                offsets.append(position)
            }
        }
        func range(_ start: Int, _ length: Int) -> Range<AttributedString.Index>? {
            guard start >= 0, length > 0, start <= raw.utf16.count - length else { return nil }
            let lo = offsets.isEmpty ? start : offsets[start]
            let hi = offsets.isEmpty ? start + length : offsets[start + length]
            guard let lower = units.index(units.startIndex, offsetBy: lo, limitedBy: units.endIndex),
                  let upper = units.index(lower, offsetBy: hi - lo, limitedBy: units.endIndex),
                  let from = AttributedString.Index(lower, within: out), let to = AttributedString.Index(upper, within: out) else { return nil }
            return from..<to
        }
        for token in line.tokens {
            guard let r = range(token.start, token.length) else { continue }
            out[r].foregroundColor = color(token.kind)
        }
        for words in line.words {
            guard let r = range(words.lowerBound, words.count) else { continue }
            out[r].backgroundColor = line.kind == .addition ? ToolrollTheme.success.opacity(0.24) : ToolrollTheme.danger.opacity(0.22)
        }
        return out
    }
}

actor DiffFileRenderCache {
    struct Key: Hashable {
        let revision: UUID
        let theme: String
        let index: Int
    }

    private var blocks: [Key: [Int: AttributedString]] = [:]
    private var budget = ByteBudget<Key>(limit: 2 * 1024 * 1024)

    fileprivate func styled(_ key: Key, rows: [DiffRow], colors: DiffCodeColors) -> AttributedString? {
        let start = key.index / 32 * 32
        for offset in [0, 32, -32] {
            let first = start + offset
            guard rows.indices.contains(first), !Task.isCancelled else { continue }
            let block = Key(revision: key.revision, theme: key.theme, index: first)
            if blocks[block] != nil {
                budget.touch(block)
                continue
            }
            var styled: [Int: AttributedString] = [:]
            for index in first..<min(first + 32, rows.count) {
                if case .line(let line) = rows[index] { styled[index] = colors.styled(line) }
            }
            blocks[block] = styled
            let cost = styled.values.reduce(256) { $0 + $1.characters.count * 8 + $1.runs.count * 128 }
            budget.record(block, cost: cost)
            for expired in budget.trim(pinned: [Key(revision: key.revision, theme: key.theme, index: start)]) {
                blocks[expired] = nil
            }
        }
        return blocks[Key(revision: key.revision, theme: key.theme, index: start)]?[key.index]
    }

    #if DEBUG
    @MainActor func styled(_ line: DiffRowLine) -> AttributedString {
        DiffCodeColors(palette: ToolrollTheme.colors).styled(line)
    }

    nonisolated func widest(for rows: [DiffRow], review: DiffReview, file: Int, version: Int) -> Int {
        rows.reduce(0) { width, row in
            guard case .line(let line) = row else { return width }
            return max(width, DiffReviewLayout.displayWidth(line.text))
        }
    }
    #endif
}

private struct IndexedDiffRows: RandomAccessCollection {
    struct Element: Identifiable {
        let row: DiffRow
        let index: Int
        var id: String { row.id }
    }

    let rows: [DiffRow]
    var startIndex: Int { rows.startIndex }
    var endIndex: Int { rows.endIndex }
    subscript(index: Int) -> Element { Element(row: rows[index], index: index) }
}

private struct DiffStyledText: View {
    let line: DiffRowLine
    let index: Int
    let layout: DiffReviewLayout.Prepared
    let cache: DiffFileRenderCache
    @State private var styled: (key: DiffFileRenderCache.Key, text: AttributedString)?

    var body: some View {
        let key = DiffFileRenderCache.Key(revision: layout.revision, theme: ToolrollAppearance.current.value.theme, index: index)
        Group {
            if let styled, styled.key == key { Text(styled.text) }
            else {
                Text(verbatim: line.text.isEmpty ? " " : line.text.replacingOccurrences(of: "\t", with: "    "))
                    .foregroundStyle(line.kind == .meta ? ToolrollTheme.muted : ToolrollTheme.ink)
            }
        }
        .task(id: key) {
            let colors = DiffCodeColors(palette: ToolrollTheme.colors)
            if let text = await cache.styled(key, rows: layout.rows, colors: colors), !Task.isCancelled {
                styled = (key, text)
            }
        }
    }
}

/// One file of a result: its changes with syntax colours and the changed words marked, long unchanged runs folded, the
/// lines between changes a tap away, read part by part so a large file never has to arrive at once. On the task's current
/// result, a tap on a line drafts a comment; the comments go back together as one revision (Send back).
struct DiffFileView: View {
    let appState: CompanionAppState
    @State private var route: DiffRoute
    @AppStorage("diff.wrapLines") private var preferredWrap: Bool?
    @Environment(\.horizontalSizeClass) private var widthClass
    private var wrapLines: Bool { preferredWrap ?? (widthClass == .compact) }
    @ScaledMetric(relativeTo: .footnote) private var gutterWidth: CGFloat = 28
    @ScaledMetric(relativeTo: .footnote) private var charWidth: CGFloat = 8
    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize
    @Environment(\.inThreadsTab) private var inThreadsTab
    @Environment(\.openRoute) private var openRoute
    @Environment(\.dismiss) private var dismiss
    @Environment(\.scenePhase) private var phase
    @State private var session: String
    @State private var liveReview: DiffReview?
    private var closeWatch: (() -> Void)?
    @State private var reload = 0
    @State private var commenting: CommentTarget?
    @State private var showFiles = false
    @State private var sendBackSource: String?
    @State private var sent = 0
    @State private var renderCache = DiffFileRenderCache()
    @State private var viewerID = UUID()
    @State private var quoteSelection: QuoteRange?
    @State private var appliedDebugComment = false
    @State private var quoted = false
    @State private var quotedCount = 0

    struct CommentTarget: Identifiable {
        let key: DiffLineKey
        let quote: String
        let kind: DiffLineKind
        var id: DiffLineKey { key }
    }

    private struct QuoteRange: Equatable {
        let old: Bool
        let anchor: Int
        var end: Int
        var range: ClosedRange<Int> { min(anchor, end)...max(anchor, end) }
    }

    init(appState: CompanionAppState, route: DiffRoute, closeWatch: (() -> Void)? = nil) {
        self.closeWatch = closeWatch
        self.appState = appState
        _session = State(initialValue: appState.canvasSession)
        if route.isLiveRun {
            _liveReview = State(initialValue: DiffReview(task: route.task, run: route.run, scope: appState.chatScope, file: nil))
        }
        _route = State(initialValue: route)
    }

    @State private var preview: DiffReview?

    var addToThread: ((String, String) -> Bool)?
    var reviewMessage: (() -> Void)?
    @State private var addFailed = false

    init(appState: CompanionAppState, direct: ResultDiffFileBody,
         addToThread: ((String, String) -> Bool)?, reviewMessage: @escaping () -> Void) {
        _session = State(initialValue: appState.canvasSession)
        self.addToThread = addToThread
        self.reviewMessage = reviewMessage
        self.appState = appState
        let lines = direct.hunks.flatMap(\.lines)
        _route = State(initialValue: DiffRoute(task: "", run: 0, file: direct.file, path: direct.path,
                                              additions: lines.filter { $0.kind == .addition }.count,
                                              deletions: lines.filter { $0.kind == .deletion }.count))
        _preview = State(initialValue: DiffReview(preview: direct))
    }

    private var review: DiffReview { preview ?? liveReview ?? DiffReviews.shared.review(task: route.task, run: route.run, app: appState) }
    private var state: DiffReview.FileState { review.state(route.file) }
    private var list: ResultDiff? {
        if preview != nil { return nil }
        if route.isLiveRun { return appState.liveRunDiff(route.run).value?.asResultDiff }
        guard let value = appState.diff(route.task).value, value.run == route.run else { return nil }
        return value
    }

    /// Comments go back only on the task's current sealed result, to a Mac that takes them.
    private var canComment: Bool {
        if preview != nil { return addToThread != nil }
        guard !route.isLiveRun, let list, list.current == true, list.source != nil else { return false }
        return appState.macFeatures?.contains(WorkFeature.flag) == true
    }

    private var canQuote: Bool {
        session == appState.canvasSession && commenting == nil && sendBackSource == nil &&
            state.failure == nil && !(route.isLiveRun && state.loading) &&
            (preview != nil ? addToThread != nil : !route.task.isEmpty && appState.chatScope != nil)
    }

    private var siblings: [DiffRoute] {
        guard let value = list, let run = value.run else { return [route] }
        let routes = value.files.filter { !$0.binary }.map {
            DiffRoute(task: route.task, run: run, file: $0.file, path: $0.path, additions: $0.additions, deletions: $0.deletions, isLiveRun: route.isLiveRun)
        }
        return routes.contains(route) ? routes : [route]
    }

    var body: some View {
        Group {
            if session == appState.canvasSession { fileView }
            else { ContentUnavailableView("Reopen Changes", systemImage: "doc") }
        }
        .onChange(of: appState.canvasSession) { dismiss() }
    }

    private var fileView: some View {
        VStack(spacing: 0) {
            pinnedFileHeader
            Divider().overlay(ToolrollTheme.hairline)
            GeometryReader { geometry in
                let viewport = max(0, geometry.size.width)
                let minHeight = max(0, geometry.size.height)
                Group {
                    if wrapLines {
                        ScrollView(.vertical) {
                            content(viewport: viewport).frame(minHeight: minHeight, alignment: .topLeading)
                        }
                    } else {
                        ScrollView([.horizontal, .vertical]) {
                            content(viewport: viewport).frame(minHeight: minHeight, alignment: .topLeading)
                        }
                        .defaultScrollAnchor(.topLeading)
                    }
                }
                .id(route)
            }
        }
        .background(ToolrollTheme.content.ignoresSafeArea())
        .navigationTitle((route.path as NSString).lastPathComponent)
        .navigationBarTitleDisplayMode(.inline)
        .toolbar(inThreadsTab ? .visible : .hidden, for: .tabBar)
        .toolbar {
            ToolbarItemGroup(placement: .topBarTrailing) {
                if siblings.count > 1 && commenting == nil && sendBackSource == nil {
                    Button { showFiles = true } label: {
                        Image(systemName: "list.bullet").font(.subheadline).foregroundStyle(ToolrollTheme.ink)
                    }
                    .accessibilityLabel("Files")
                    .accessibilityHint("Jump to another changed file")
                }
                Menu {
                    Picker("Long lines", selection: Binding(get: { wrapLines }, set: { preferredWrap = $0 })) {
                        Label("Scroll sideways", systemImage: "arrow.left.and.right").tag(false)
                        Label("Wrap long lines", systemImage: "text.alignleft").tag(true)
                    }
                } label: {
                    Image(systemName: wrapLines ? "text.alignleft" : "arrow.left.and.right")
                        .font(.subheadline)
                        .foregroundStyle(ToolrollTheme.ink)
                }
                .accessibilityLabel("Long lines")
                .accessibilityValue(wrapLines ? "Wrapped" : "Scroll sideways")
            }
        }
        .scrollDismissesKeyboard(.interactively)
        .composerBar {
            if let target = commenting {
                LineCommentComposer(app: appState, review: review, key: target.key, quote: target.quote, initial: review.draft(for: target.key)?.note ?? "",
                                    atLimit: preview == nil && !review.canAddComment(for: target.key),
                                    cancel: { commenting = nil }) { note in
                    guard session == appState.canvasSession else { return false }
                    if preview != nil {
                        let quote = DiffReviewEngine.messageQuote(path: target.key.path, start: target.key.line,
                                                                  old: target.key.side == "old", lines: [target.quote])
                        guard addToThread?(quote, note) == true else { addFailed = true; return false }
                        confirmQuote()
                    } else {
                        guard review.setComment(note, for: target.key, quote: target.quote) else { return false }
                    }
                    commenting = nil
                    return true
                }
                .id(target.key)
            } else if let source = sendBackSource {
                SendBackComposer(app: appState, review: review, current: list?.current == true && list?.source == source,
                                 cancel: { sendBackSource = nil }) { await send(source: source) }
            } else if let selection = quoteSelection {
                quoteSelectionBar(selection)
            } else {
                if quoted {
                    quoteBar
                } else if preview == nil {
                    bottomBar
                } else if canComment {
                    Text("Tap a line to comment.").font(.footnote).foregroundStyle(.secondary).padding(12)
                }
            }
        }
        .onChange(of: route.file, initial: true) { _, file in review.showing(file, owner: viewerID) }
        .onDisappear { review.showing(nil, owner: viewerID) }
        .onChange(of: route) { quoteSelection = nil; quoted = false }
        .task(id: "\(phase)-\(appState.refreshTick)-\(route.file)-\(reload)-\(showFiles)") {
            guard phase == .active, !showFiles, preview == nil, session == appState.canvasSession else { return }
            let opened = route
            if route.isLiveRun {
                if list == nil { await appState.loadLiveRunDiff(runId: route.run, taskId: route.task, quiet: true) }
            } else if list == nil { await appState.loadDiff(route.task, quiet: true) }
            guard !Task.isCancelled, route == opened, session == appState.canvasSession else { return }
            let old = state.assembly
            await review.load(opened, app: appState)
            guard !Task.isCancelled, route == opened, session == appState.canvasSession else { return }
            if route.isLiveRun, old != state.assembly { quoteSelection = nil }
            #if DEBUG
            await review.waitForRows(opened.file)
            guard !Task.isCancelled, route == opened, session == appState.canvasSession else { return }
            await applyDebugComment()
            #endif
        }
        .navigationDestination(isPresented: $showFiles) {
            DiffFilesView(files: (list?.files ?? []).filter { !$0.binary }, current: route.file,
                           comments: Dictionary(grouping: review.drafts, by: \.key.path).mapValues(\.count)) { entry in
                if let next = siblings.first(where: { $0.file == entry.file }) { route = next }
            }
        }
        .alert("Reopen this chat to add the comment.", isPresented: $addFailed) {
            Button("OK", role: .cancel) {}
        }
        .sensoryFeedback(.success, trigger: sent)
        .sensoryFeedback(.success, trigger: quotedCount)
        .userActivity(TaskDetailView.handoffActivity, isActive: handoffURL != nil) { activity in
            activity.title = (route.path as NSString).lastPathComponent
            activity.webpageURL = handoffURL
            activity.isEligibleForHandoff = true
            activity.isEligibleForSearch = false
            activity.isEligibleForPublicIndexing = false
        }
    }

    private func send(source: String) async {
        guard session == appState.canvasSession, list?.current == true, list?.source == source else { return }
        if let result = await review.sendBack(source: source, app: appState), session == appState.canvasSession {
            sendBackSource = nil
            sent += 1
            await appState.loadTask(route.task, quiet: true)
            if session == appState.canvasSession { openRoute(.task(result.task)) }
        }
    }

    // DEBUG `--debug-comment`: opens with a comment drafted on the first added line (`--debug-send-back` then shows
    // the send-back composer; `--debug-send-back-now` sends it). The Simulator has no UI automation here.
    private func applyDebugComment() async {
        #if DEBUG
        guard preview == nil, ProcessInfo.processInfo.arguments.contains("--debug-comment"), review.drafts.isEmpty else { return }
        if !appliedDebugComment, state.assembly.body != nil, !route.isLiveRun {
            appliedDebugComment = true
            let first = review.rows(route.file).compactMap { row -> DiffRowLine? in
                if case .line(let line) = row, line.kind == .addition { return line }
                return nil
            }.first
            if let first, let key = first.key {
                review.setComment("Keep the old name as a deprecated alias so callers don't break.", for: key, quote: first.text)
            }
            let args = ProcessInfo.processInfo.arguments
            if args.contains("--debug-expand"), let gap = review.rows(route.file).compactMap({ row -> DiffGap? in if case .gap(let gap) = row { return gap } else { return nil } }).first {
                await review.expand(gap, file: route.file, app: appState, liveRun: route.isLiveRun)
            }
            guard !Task.isCancelled, session == appState.canvasSession else { return }
            if args.contains("--debug-send-back") { sendBackSource = list?.source }
            if args.contains("--debug-send-back-now") {
                review.type("Also add a test for the rounding.")
                if let source = list?.source { await send(source: source) }
            }
        }
        #endif
    }

    private var bandSurface: Color {
        ToolrollTheme.isSystemTheme ? ToolrollTheme.paper : (colorScheme == .dark ? ToolrollTheme.surface : ToolrollTheme.paper)
    }

    private var pinnedFileHeader: some View {
        HStack(spacing: 8) {
            if route.isLiveRun {
                StatusLabel(word: "Live", tone: .live)
            }
            Text(route.path)
                .font(.caption.monospaced())
                .foregroundStyle(ToolrollTheme.muted)
                .lineLimit(1)
                .truncationMode(.head)
                .textSelection(.enabled)
            Spacer(minLength: 8)
            HStack(spacing: 8) {
                HStack(spacing: 5) {
                    Text("+\(route.additions)").foregroundStyle(ToolrollTheme.success)
                    Text("−\(route.deletions)").foregroundStyle(ToolrollTheme.danger)
                }
                .font(.caption.monospacedDigit().weight(.semibold))
                if !dynamicTypeSize.isAccessibilitySize {
                    DiffStatPips(additions: route.additions, deletions: route.deletions)
                }
            }
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 9)
        .background(bandSurface)
        .accessibilityElement(children: .combine)
    }

    // MARK: Content

    @ViewBuilder
    private func content(viewport: CGFloat) -> some View {
        let state = self.state
        LazyVStack(alignment: .leading, spacing: 0) {
            if let failure = state.failure, route.isLiveRun {
                failureView(failure, viewport: viewport)
            } else if let body = state.assembly.body, let layout = state.prepared {
                let width = wrapLines ? viewport : max(viewport,
                    CGFloat(layout.widest)
                        * charWidth * 1.12 + gutterWidth * 2 + 52)
                if body.hunks.isEmpty {
                    Text(body.meta.isEmpty ? "No line changes to show." : body.meta.joined(separator: "\n"))
                        .font(.footnote.monospaced())
                        .foregroundStyle(ToolrollTheme.muted)
                        .padding(16)
                        .frame(width: viewport, alignment: .leading)
                }
                ForEach(IndexedDiffRows(rows: layout.rows)) { item in
                    let row = item.row
                    rowView(row, index: item.index, layout: layout, viewport: viewport)
                        .frame(width: width, alignment: .leading)
                        .background { if Self.isBand(row) { bandSurface } }
                        .overlay(alignment: .top) { if Self.isBand(row) { Divider().overlay(ToolrollTheme.hairline) } }
                        .overlay(alignment: .bottom) { if Self.isBand(row) { Divider().overlay(ToolrollTheme.hairline) } }
                }
                if !state.assembly.complete {
                    partStatus(state, viewport: viewport)
                }
                if let problem = state.contextProblem ?? state.gapProblem {
                    fileNotice(DiffPhoneCopy.problem(problem), viewport: viewport)
                } else if state.assembly.linesTruncated {
                    fileNotice("Some lines are too long to show here.", viewport: viewport)
                }
            } else if let failure = state.failure {
                failureView(failure, viewport: viewport)
            } else {
                ProgressView()
                    .frame(width: viewport)
                    .padding(.vertical, 40)
            }
        }
        .padding(.bottom, 16)
    }

    private func fileNotice(_ words: String, viewport: CGFloat) -> some View {
        VStack(alignment: .leading, spacing: 6) {
            Text(words)
                .font(.footnote)
                .foregroundStyle(ToolrollTheme.muted)
                .fixedSize(horizontal: false, vertical: true)
            if preview == nil {
                FullDiffButton(app: appState, task: route.isLiveRun ? nil : route.task, run: route.run, file: route.file)
            }
        }
        .padding(.horizontal, 16)
        .padding(.vertical, 10)
        .frame(width: viewport, alignment: .leading)
    }

    private var handoffURL: URL? { preview == nil ? appState.handoffURL(task: route.task) : nil }

    @ViewBuilder
    private func partStatus(_ state: DiffReview.FileState, viewport: CGFloat) -> some View {
        if let failure = state.failure {
            failureView(failure, viewport: viewport)
        } else {
            HStack(spacing: 8) {
                ProgressView().controlSize(.small)
                Text(state.assembly.parts.map { "Loading more of this file (\(state.assembly.received) of \($0))…" } ?? "Loading more of this file…")
                    .font(.footnote)
                    .foregroundStyle(ToolrollTheme.muted)
            }
            .padding(16)
            .frame(width: viewport, alignment: .leading)
        }
    }

    private func failureView(_ failure: String, viewport: CGFloat) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            Text("Couldn't load this file")
                .font(.headline)
                .foregroundStyle(ToolrollTheme.ink)
            Text(failure)
                .font(.subheadline)
                .foregroundStyle(ToolrollTheme.muted)
            Button("Try again") { reload += 1 }
                .font(.subheadline.weight(.semibold))
                .foregroundStyle(ToolrollTheme.ink)
                .frame(minHeight: 44)
        }
        .padding(16)
        .frame(width: viewport, alignment: .leading)
    }

    @ViewBuilder
    private func rowView(_ row: DiffRow, index: Int, layout: DiffReviewLayout.Prepared, viewport: CGFloat) -> some View {
        switch row {
        case .header(_, let text):
            Text(text)
                .font(.caption.monospaced())
                .typesettingLanguage(Locale.Language(identifier: "zxx"))
                .foregroundStyle(ToolrollTheme.muted)
                .lineLimit(1)
                .padding(.horizontal, 12)
                .padding(.vertical, 6)
                .frame(maxWidth: .infinity, alignment: .leading)
                .background(ToolrollTheme.raised)
                .accessibilityLabel("In \(text)")
                .accessibilityAddTraits(.isHeader)
        case .line(let line):
            VStack(alignment: .leading, spacing: 0) {
                lineView(line, index: index, layout: layout)
                if let key = line.key, let draft = review.draft(for: key) {
                    commentCard(draft, line: line).frame(width: viewport, alignment: .leading)
                }
            }
        case .fold(let id, let hidden):
            expander(label: hidden == 1 ? "Show 1 unchanged line" : "Show \(hidden) unchanged lines", icon: "arrow.up.and.down", loading: false) {
                review.unfold(id, file: route.file)
            }
        case .gap(let gap) where preview != nil || state.contextProblem != nil:
            if let hidden = gap.hidden {
                Text(hidden == 1 ? "1 unchanged line" : "\(hidden) unchanged lines")
                    .font(.caption.weight(.medium))
                    .foregroundStyle(ToolrollTheme.subtle)
                    .padding(.horizontal, 14)
                    .frame(minHeight: 30)
                    .frame(maxWidth: .infinity, alignment: .leading)
            }
        case .gap(let gap):
            let loading = state.gapLoading.contains(gap.id)
            expander(label: gapLabel(gap), icon: gap.newRange == nil ? "arrow.down" : "arrow.up.and.down", loading: loading) {
                let opened = route
                Task {
                    guard session == appState.canvasSession, route == opened else { return }
                    await review.expand(gap, file: opened.file, app: appState, liveRun: opened.isLiveRun)
                }
            }
        }
    }

    /// Folds and gaps: full-width bands between the code.
    private static func isBand(_ row: DiffRow) -> Bool {
        switch row {
        case .fold, .gap: return true
        default: return false
        }
    }

    private func gapLabel(_ gap: DiffGap) -> String {
        guard let hidden = gap.hidden else { return "Show more below" }
        if hidden <= gap.count { return hidden == 1 ? "Show 1 unchanged line" : "Show \(hidden) unchanged lines" }
        return "Show \(gap.count) of \(hidden) unchanged lines"
    }

    private func expander(label: String, icon: String, loading: Bool, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            HStack(spacing: 8) {
                if loading { ProgressView().controlSize(.mini) } else { Image(systemName: icon).font(.caption2.weight(.semibold)) }
                Text(label).font(.caption.weight(.medium))
                Spacer(minLength: 0)
            }
            .foregroundStyle(ToolrollTheme.muted)
            .padding(.horizontal, 14)
            .frame(minHeight: DesignTokens.targetTouch)
            .frame(maxWidth: .infinity, alignment: .leading)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .disabled(loading)
    }

    private func lineView(_ line: DiffRowLine, index: Int, layout: DiffReviewLayout.Prepared) -> some View {
        let commented = line.key.flatMap { review.draft(for: $0) } != nil
        let number = quoteSelection?.old == true ? line.oldLine : line.newLine
        let selectedForQuote = number.map { quoteSelection?.range.contains($0) == true } ?? false
        return HStack(alignment: .top, spacing: 6) {
            if dynamicTypeSize.isAccessibilitySize || widthClass == .compact {
                Text((line.newLine ?? line.oldLine).map(String.init) ?? "")
                    .frame(width: gutterWidth, alignment: .trailing)
                    .foregroundStyle(gutterColor(line.kind))
            } else {
                Text(line.oldLine.map(String.init) ?? "")
                    .frame(width: gutterWidth, alignment: .trailing)
                    .foregroundStyle(gutterColor(line.kind))
                Text(line.newLine.map(String.init) ?? "")
                    .frame(width: gutterWidth, alignment: .trailing)
                    .foregroundStyle(gutterColor(line.kind))
            }

            Rectangle()
                .fill(selectedForQuote ? DesignTokens.selection : (commented ? ToolrollTheme.ink : ToolrollTheme.hairline))
                .frame(width: 2)
                .padding(.vertical, -2)

            Text(marker(line.kind))
                .foregroundStyle(markerColor(line.kind))
                .fontWeight(.bold)

            DiffStyledText(line: line, index: index, layout: layout, cache: renderCache)
                .fixedSize(horizontal: !wrapLines, vertical: true)
                .frame(maxWidth: .infinity, alignment: .leading)
        }
        .font(.footnote.monospaced())
        .typesettingLanguage(Locale.Language(identifier: "zxx"))
        .padding(.horizontal, 10)
        .padding(.vertical, 2.5)
        .frame(maxWidth: .infinity, minHeight: canComment ? DesignTokens.targetTouch : nil, alignment: .leading)
        .background(Rectangle().fill(selectedForQuote ? ToolrollTheme.changedMark : background(line.kind)))
        .contentShape(Rectangle())
        .contextMenu { quoteActions(line) }
        .onTapGesture {
            if quoteSelection != nil { select(line) }
            else { comment(on: line) }
        }
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(accessibilityText(line) + (commented ? ", has your comment" : ""))
        .accessibilityAddTraits(selectedForQuote ? .isSelected : [])
        .accessibilityActions {
            if canComment, line.key != nil, quoteSelection == nil {
                Button(commented ? "Edit comment" : "Comment") { comment(on: line) }
            }
            quoteActions(line)
        }
    }

    @ViewBuilder private func quoteActions(_ line: DiffRowLine) -> some View {
        if canQuote, let key = line.key {
            Button("Quote in message") {
                appendQuote(DiffReviewEngine.messageQuote(path: key.path, start: key.line,
                                                           old: key.side == "old", lines: [line.text]))
            }
            Button(quoteSelection == nil ? "Select lines to quote" : "Extend selection") { select(line) }
        }
    }

    private func select(_ line: DiffRowLine) {
        guard canQuote, let key = line.key else { return }
        if var range = quoteSelection, let end = range.old ? line.oldLine : line.newLine {
            range.end = end
            quoteSelection = range
        } else {
            quoteSelection = QuoteRange(old: key.side == "old", anchor: key.line, end: key.line)
        }
    }

    private func appendQuote(_ text: String) {
        guard canQuote else { return }
        if preview != nil {
            guard addToThread?(text, "") == true else { addFailed = true; return }
        } else {
            appState.leadChat.appendQuote(text, task: route.task)
        }
        confirmQuote()
    }

    private func confirmQuote() {
        quoteSelection = nil
        quoted = true
        quotedCount += 1
        AccessibilityNotification.Announcement("Added to draft").post()
    }

    private func openQuotedMessage() {
        guard session == appState.canvasSession else { return }
        quoted = false
        if let reviewMessage { reviewMessage(); return }
        let chat = appState.leadChat
        closeWatch?()
        chat.open(.task(route.task), title: appState.row(route.task)?.title)
        chat.canvasFocusTarget = chat.thread
    }

    private func quoteSelectionBar(_ selection: QuoteRange) -> some View {
        let lines = review.rows(route.file).compactMap { row -> DiffLine? in
            guard case .line(let line) = row, let n = selection.old ? line.oldLine : line.newLine,
                  selection.range.contains(n) else { return nil }
            return DiffLine(kind: line.kind, text: line.text, oldLine: line.oldLine, newLine: line.newLine)
        }
        let quote = DiffReviewEngine.messageQuote(path: route.path, range: selection.range, old: selection.old, lines: lines)
        return quoteControls {
            Button { quoteSelection = nil } label: {
                Label("Cancel", systemImage: "xmark").labelStyle(.iconOnly)
                    .frame(width: DesignTokens.targetTouch, height: DesignTokens.targetTouch)
            }.keyboardShortcut(.cancelAction)
            Text(quote == nil ? "Show hidden lines first" : "\(selection.range.count) selected")
                .monospacedDigit().foregroundStyle(.secondary)
            Button { if let quote { appendQuote(quote) } } label: {
                Text("Quote").frame(minHeight: DesignTokens.targetTouch)
            }
            .keyboardShortcut("'", modifiers: .command)
            .accessibilityLabel("Quote in message")
            .disabled(quote == nil || !canQuote)
        }
    }

    private var quoteBar: some View {
        quoteControls {
            Text("Added to draft").foregroundStyle(.secondary)
            Button(action: openQuotedMessage) { Text("Open message").frame(minHeight: DesignTokens.targetTouch) }
            Button { quoted = false } label: {
                Image(systemName: "xmark").frame(width: DesignTokens.targetTouch, height: DesignTokens.targetTouch)
            }
            .accessibilityLabel("Dismiss")
        }
    }

    private func quoteControls<Controls: View>(@ViewBuilder content: () -> Controls) -> some View {
        ViewThatFits(in: .horizontal) {
            HStack(spacing: 16) { content() }.fixedSize()
            VStack(spacing: 2) { content() }
        }
        .font(.callout)
        .padding(.horizontal)
    }

    private func comment(on line: DiffRowLine) {
        guard commenting == nil, sendBackSource == nil, canComment, let key = line.key else { return }
        commenting = CommentTarget(key: key, quote: line.text, kind: line.kind)
    }

    private func commentCard(_ draft: DiffReview.Draft, line: DiffRowLine) -> some View {
        Button {
            guard commenting == nil, sendBackSource == nil, quoteSelection == nil else { return }
            commenting = CommentTarget(key: draft.key, quote: draft.quote, kind: line.kind)
        } label: {
            HStack(alignment: .top, spacing: 10) {
                Image(systemName: "text.bubble")
                    .font(.footnote)
                    .foregroundStyle(ToolrollTheme.muted)
                    .padding(.top, 1)
                VStack(alignment: .leading, spacing: 2) {
                    Text("Your comment · not sent yet")
                        .font(.caption)
                        .foregroundStyle(ToolrollTheme.muted)
                    Text(draft.note)
                        .font(.subheadline)
                        .foregroundStyle(ToolrollTheme.ink)
                        .multilineTextAlignment(.leading)
                        .fixedSize(horizontal: false, vertical: true)
                }
                Spacer(minLength: 0)
            }
            .padding(12)
            .background(ToolrollTheme.paper, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
            .padding(.horizontal, 12)
            .padding(.vertical, 6)
        }
        .buttonStyle(.plain)
        .accessibilityLabel("Your comment, not sent yet: \(draft.note)")
        .accessibilityHint("Edit it")
    }

    // MARK: Bottom

    @ViewBuilder
    private var bottomBar: some View {
        let files = siblings
        let index = files.firstIndex(of: route)
        let draftsWaiting = review.hasSomethingToSend
        if draftsWaiting || (files.count > 1 && index != nil) || canComment {
            VStack(spacing: 0) {
                Divider().overlay(ToolrollTheme.hairline)
                if draftsWaiting {
                    HStack(spacing: 12) {
                        Text(review.commentCount == 1 ? "1 comment" : review.commentCount == 0 ? "A note" : "\(review.commentCount) comments")
                            .font(.subheadline.weight(.medium))
                            .foregroundStyle(ToolrollTheme.ink)
                        Spacer(minLength: 8)
                        Button("Review feedback") { sendBackSource = list?.source }
                            .accessibilityIdentifier("Send back")
                            .buttonStyle(.borderedProminent)
                            .controlSize(.large)
                            .layoutPriority(1)
                            .disabled(list?.source == nil)
                    }
                    .padding(.horizontal, 16)
                    .padding(.top, 10)
                    .padding(.bottom, files.count > 1 ? 2 : 10)
                } else if canComment {
                    Text("Tap a line to comment on it.")
                        .font(.footnote)
                        .foregroundStyle(ToolrollTheme.muted)
                        .frame(maxWidth: .infinity)
                        .padding(.top, 8)
                        .padding(.bottom, files.count > 1 ? 0 : 8)
                }
                if files.count > 1, let index {
                    fileStepper(files: files, index: index)
                }
            }
            .background(ToolrollTheme.paper)
        }
    }

    private func fileStepper(files: [DiffRoute], index: Int) -> some View {
        HStack {
            Button {
                route = files[index - 1]
            } label: {
                Image(systemName: "chevron.left")
                    .font(.subheadline.weight(.semibold))
                    .frame(minWidth: 44, minHeight: 44)
            }
            .disabled(index == 0)
            .accessibilityLabel("Previous file")

            Spacer()

            Button { showFiles = true } label: {
                VStack(spacing: 1) {
                    Text((route.path as NSString).lastPathComponent)
                        .font(.caption.monospaced().weight(.medium))
                        .foregroundStyle(ToolrollTheme.ink)
                        .lineLimit(1)
                    Text("\(index + 1) of \(files.count)")
                        .font(.caption2.monospacedDigit())
                        .foregroundStyle(ToolrollTheme.muted)
                }
                .frame(minHeight: 44)
            }
            .buttonStyle(.plain)
            .accessibilityLabel("File \(index + 1) of \(files.count)")
            .accessibilityHint("Shows every changed file")

            Spacer()

            Button {
                route = files[index + 1]
            } label: {
                Image(systemName: "chevron.right")
                    .font(.subheadline.weight(.semibold))
                    .frame(minWidth: 44, minHeight: 44)
            }
            .disabled(index == files.count - 1)
            .accessibilityLabel("Next file")
        }
        .foregroundStyle(ToolrollTheme.ink)
        .padding(.horizontal, 12)
    }

    private func gutterColor(_ kind: DiffLineKind) -> Color {
        switch kind {
        case .addition: return ToolrollTheme.success.opacity(0.85)
        case .deletion: return ToolrollTheme.danger.opacity(0.85)
        default: return ToolrollTheme.subtle
        }
    }

    private func marker(_ kind: DiffLineKind) -> String {
        switch kind {
        case .addition: return "+"
        case .deletion: return "−"
        default: return " "
        }
    }

    private func markerColor(_ kind: DiffLineKind) -> Color {
        switch kind {
        case .addition: return ToolrollTheme.success
        case .deletion: return ToolrollTheme.danger
        default: return ToolrollTheme.subtle
        }
    }

    private func background(_ kind: DiffLineKind) -> Color {
        switch kind {
        case .addition: return ToolrollTheme.diffAddFill
        case .deletion: return ToolrollTheme.diffDelFill
        default: return .clear
        }
    }

    private func accessibilityText(_ line: DiffRowLine) -> String {
        let text = line.text.isEmpty ? "blank line" : line.text
        switch line.kind {
        case .addition: return "Added, line \(line.newLine ?? 0): \(text)"
        case .deletion: return "Removed, line \(line.oldLine ?? 0): \(text)"
        default: return "Line \(line.newLine ?? line.oldLine ?? 0): \(text)"
        }
    }
}

struct FullDiffButton: View {
    let app: CompanionAppState
    let task: String?
    let run: Int
    let file: Int?
    @State private var presenting = false
    @State private var cursors = [""]
    @State private var page: DiffTextPage?
    @State private var failure: String?

    var body: some View {
        Button("Read full changes") {
            cursors = [""]
            page = nil
            failure = nil
            presenting = true
        }
        .frame(minHeight: DesignTokens.targetTouch)
        .sheet(isPresented: $presenting) {
            NavigationStack {
                VStack {
                    if let page {
                        if page.truncated { Text("Only part of these changes was captured.").font(DesignTokens.typeFootnote) }
                        ScrollView {
                            Text(verbatim: page.text)
                                .font(DesignTokens.typeFootnote.monospaced()).textSelection(.enabled)
                                .frame(maxWidth: .infinity, alignment: .leading)
                        }
                        .id(cursors.count)
                    } else if let failure {
                        Text(failure)
                        Button("Reload") { self.failure = nil; cursors = [""] }
                    } else { ProgressView() }
                    HStack {
                        if cursors.count > 1 {
                            Button("Previous") { self.page = nil; failure = nil; cursors.removeLast() }
                        }
                        Spacer()
                        if let next = page?.next {
                            Button("Next") { self.page = nil; cursors.append(next) }
                        }
                    }
                    .buttonStyle(.bordered).controlSize(.large)
                    if let url = app.listURL("/r/\(run)?tab=changes") {
                        Button("Copy result link") { UIPasteboard.general.url = url }.frame(minHeight: DesignTokens.targetTouch)
                    }
                }
                .padding()
                .navigationTitle("Changes")
                .navigationBarTitleDisplayMode(.inline)
                .toolbar { Button("Done") { presenting = false } }
                .task(id: [cursors.last ?? "", failure ?? ""]) {
                    guard failure == nil, let cursor = cursors.last else { return }
                    do {
                        let result = try await app.chatFetch(scope: app.chatScope) { [task, run, file] in
                            try await $0.diffPage(task: task, run: run, file: file, cursor: cursor)
                        }
                        if !Task.isCancelled { page = result }
                    } catch {
                        if !Task.isCancelled { failure = (error as? CompanionRPCError)?.message ?? "Couldn’t load these changes." }
                    }
                }
            }
        }
        .onChange(of: app.chatScope) { presenting = false; page = nil }
    }
}
