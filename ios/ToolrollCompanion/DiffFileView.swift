import SwiftUI
import ToolrollCompanionCore
import ToolrollSharedUI

/// Colours for code in a diff: muted, in both schemes, so changes (the green and vermilion fills) still lead.
@MainActor enum DiffCodeColors {
    static var keyword: Color { ToolrollTheme.colors.syntaxKeyword }
    static var string: Color { ToolrollTheme.colors.syntaxString }
    static var number: Color { ToolrollTheme.colors.syntaxNumber }
    static var type: Color { ToolrollTheme.colors.syntaxFunction }
    static var comment: Color { ToolrollTheme.colors.syntaxComment }
    static let addedWords = ToolrollTheme.success.opacity(0.24)
    static let removedWords = ToolrollTheme.danger.opacity(0.22)

    static func color(_ kind: SyntaxKind) -> Color {
        switch kind {
        case .keyword: return keyword
        case .string: return string
        case .number: return number
        case .type: return type
        case .comment: return comment
        }
    }

    /// A line as styled text: its syntax colours, then its changed words on a stronger fill.
    static func styled(_ line: DiffRowLine) -> AttributedString {
        let text = line.text.isEmpty ? " " : line.text
        var out = AttributedString(text)
        out.foregroundColor = line.kind == .meta ? ToolrollTheme.muted : ToolrollTheme.ink
        let units = text.utf16
        func range(_ start: Int, _ length: Int) -> Range<AttributedString.Index>? {
            guard start >= 0, length > 0, start + length <= units.count,
                  let lower = units.index(units.startIndex, offsetBy: start, limitedBy: units.endIndex),
                  let upper = units.index(lower, offsetBy: length, limitedBy: units.endIndex),
                  let from = AttributedString.Index(lower, within: out), let to = AttributedString.Index(upper, within: out) else { return nil }
            return from..<to
        }
        for token in line.tokens {
            guard let r = range(token.start, token.length) else { continue }
            out[r].foregroundColor = color(token.kind)
        }
        for words in line.words {
            guard let r = range(words.lowerBound, words.count) else { continue }
            out[r].backgroundColor = line.kind == .addition ? addedWords : removedWords
        }
        return out
    }
}

/// One file of a result: its changes with syntax colours and the changed words marked, long unchanged runs folded, the
/// lines between changes a tap away, read part by part so a large file never has to arrive at once. On the task's current
/// result, a tap on a line drafts a comment; the comments go back together as one revision (Send back).
struct DiffFileView: View {
    let appState: CompanionAppState
    @State private var route: DiffRoute
    @AppStorage("diff.wrapLines") private var wrapLines = false
    @ScaledMetric(relativeTo: .footnote) private var gutterWidth: CGFloat = 28
    @ScaledMetric(relativeTo: .footnote) private var charWidth: CGFloat = 8
    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize
    @Environment(\.inThreadsTab) private var inThreadsTab
    @Environment(\.openRoute) private var openRoute
    @State private var commenting: CommentTarget?
    @State private var showFiles = false
    @State private var sendBackSource: String?
    @State private var sent = 0
    @State private var showOpenOnMac = false

    struct CommentTarget: Identifiable {
        let key: DiffLineKey
        let quote: String
        let kind: DiffLineKind
        var id: DiffLineKey { key }
    }

    init(appState: CompanionAppState, route: DiffRoute) {
        self.appState = appState
        _route = State(initialValue: route)
    }

    @State private var preview: DiffReview?

    var addToThread: ((String, String) -> Bool)?
    var reviewMessage: (() -> Void)?
    @State private var addedToMessage = false
    @State private var addFailed = false

    init(appState: CompanionAppState, direct: ResultDiffFileBody,
         addToThread: ((String, String) -> Bool)?, reviewMessage: @escaping () -> Void) {
        self.addToThread = addToThread
        self.reviewMessage = reviewMessage
        self.appState = appState
        let lines = direct.hunks.flatMap(\.lines)
        _route = State(initialValue: DiffRoute(task: "", run: 0, file: direct.file, path: direct.path,
                                              additions: lines.filter { $0.kind == .addition }.count,
                                              deletions: lines.filter { $0.kind == .deletion }.count))
        _preview = State(initialValue: DiffReview(preview: direct))
    }

    private var review: DiffReview { preview ?? DiffReviews.shared.review(task: route.task, run: route.run, app: appState) }
    private var state: DiffReview.FileState { review.state(route.file) }
    private var list: ResultDiff? {
        if preview != nil { return nil }
        if route.isLiveRun, let live = appState.liveRunDiff(route.run).value {
            return live.asResultDiff
        }
        guard let value = appState.diff(route.task).value, value.run == route.run else { return nil }
        return value
    }

    /// Comments go back only on the task's current sealed result, to a Mac that takes them.
    private var canComment: Bool {
        if preview != nil { return addToThread != nil }
        guard !route.isLiveRun, let list, list.current == true, list.source != nil else { return false }
        return appState.macFeatures?.contains(WorkFeature.flag) == true
    }

    private var siblings: [DiffRoute] {
        guard let value = list, let run = value.run else { return [route] }
        let routes = value.files.filter { !$0.binary }.map {
            DiffRoute(task: route.task, run: run, file: $0.file, path: $0.path, additions: $0.additions, deletions: $0.deletions, isLiveRun: route.isLiveRun)
        }
        return routes.contains(route) ? routes : [route]
    }

    var body: some View {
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
                    Picker("Long lines", selection: $wrapLines) {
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
                LineCommentComposer(key: target.key, quote: target.quote, initial: review.draft(for: target.key)?.note ?? "",
                                    cancel: { commenting = nil }) { note in
                    if preview != nil {
                        let quote = DiffReviewEngine.messageQuote(path: target.key.path, start: target.key.line,
                                                                  old: target.key.side == "old", lines: [target.quote])
                        guard addToThread?(quote, note) == true else { addFailed = true; return }
                        addedToMessage = true
                    } else {
                        review.setComment(note, for: target.key, quote: target.quote)
                    }
                    commenting = nil
                }
                .id(target.key)
            } else if let source = sendBackSource {
                SendBackComposer(review: review, current: list?.current == true && list?.source == source,
                                 cancel: { sendBackSource = nil }) { await send(source: source) }
            } else if preview == nil {
                bottomBar
            } else if addedToMessage, let reviewMessage {
                Button("Review message", action: reviewMessage).frame(minHeight: 44)
            } else if canComment {
                Text("Tap a line to comment.").font(.footnote).foregroundStyle(.secondary).padding(12)
            }
        }
        .task(id: "\(appState.refreshTick)#\(route.task)#\(route.run)#\(route.file)#\(route.isLiveRun)") {
            guard preview == nil else { return }
            if route.isLiveRun {
                if appState.liveRunDiff(route.run).value == nil {
                    await appState.loadLiveRunDiff(runId: route.run, taskId: route.task, quiet: true)
                }
                await review.load(file: route.file, app: appState, liveRun: true)
            } else {
                if list == nil { await appState.loadDiff(route.task, quiet: true) }
                await review.load(file: route.file, app: appState)
            }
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
        .userActivity(TaskDetailView.handoffActivity, isActive: handoffURL != nil) { activity in
            activity.title = (route.path as NSString).lastPathComponent
            activity.webpageURL = handoffURL
            activity.isEligibleForHandoff = true
            activity.isEligibleForSearch = false
            activity.isEligibleForPublicIndexing = false
        }
        .confirmationDialog("Open on your Mac", isPresented: $showOpenOnMac, titleVisibility: .visible) {
            if let url = handoffURL {
                Button("Copy link") { UIPasteboard.general.url = url }
            }
            Button("OK", role: .cancel) {}
        } message: {
            Text("Your Mac shows this task in its Dock as a Handoff icon. Click it to open the task in Toolroll, or copy the link.")
        }
        .onAppear(perform: applyDebugComment)
    }

    private func send(source: String) async {
        guard list?.current == true, list?.source == source else { return }
        if let result = await review.sendBack(source: source, app: appState) {
            sendBackSource = nil
            sent += 1
            await appState.loadTask(route.task, quiet: true)
            openRoute(.task(result.task))
        }
    }

    // DEBUG `--debug-comment`: opens with a comment drafted on the first added line (`--debug-send-back` then shows
    // the send-back composer; `--debug-send-back-now` sends it). The Simulator has no UI automation here.
    private func applyDebugComment() {
        #if DEBUG
        guard preview == nil, ProcessInfo.processInfo.arguments.contains("--debug-comment"), review.drafts.isEmpty else { return }
        Task {
            while review.state(route.file).assembly.body == nil, !Task.isCancelled { try? await Task.sleep(for: .milliseconds(200)) }
            let first = review.rows(route.file).compactMap { row -> DiffRowLine? in
                if case .line(let line) = row, line.kind == .addition { return line }
                return nil
            }.first
            if let first, let key = first.key {
                review.setComment("Keep the old name as a deprecated alias so callers don't break.", for: key, quote: first.text)
            }
            let args = ProcessInfo.processInfo.arguments
            if args.contains("--debug-expand"), let gap = review.rows(route.file).compactMap({ row -> DiffGap? in if case .gap(let gap) = row { return gap } else { return nil } }).first {
                await review.expand(gap, file: route.file, app: appState)
            }
            if args.contains("--debug-send-back") { sendBackSource = list?.source }
            if args.contains("--debug-send-back-now") {
                review.overallNote = "Also add a test for the rounding."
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
            if let body = state.assembly.body {
                let rows = review.rows(route.file)
                let widest = rows.reduce(0) { widest, row in
                    if case .line(let line) = row { return max(widest, line.text.count) }
                    return widest
                }
                let lineWidth = max(viewport, CGFloat(widest) * charWidth * 1.12 + gutterWidth * 2 + 52)
                let width = wrapLines ? viewport : lineWidth
                if body.hunks.isEmpty {
                    Text(body.meta.isEmpty ? "No line changes to show." : body.meta.joined(separator: "\n"))
                        .font(.footnote.monospaced())
                        .foregroundStyle(ToolrollTheme.muted)
                        .padding(16)
                        .frame(width: viewport, alignment: .leading)
                }
                ForEach(rows) { row in
                    rowView(row, viewport: viewport)
                        .frame(width: width, alignment: .leading)
                        .background { if Self.isBand(row) { bandSurface } }
                        .overlay(alignment: .top) { if Self.isBand(row) { Divider().overlay(ToolrollTheme.hairline) } }
                        .overlay(alignment: .bottom) { if Self.isBand(row) { Divider().overlay(ToolrollTheme.hairline) } }
                }
                if !state.assembly.complete {
                    partStatus(state, viewport: viewport)
                }
                if let problem = state.contextProblem ?? state.gapProblem {
                    macNote(DiffPhoneCopy.problem(problem), viewport: viewport)
                }
                if state.assembly.linesTruncated {
                    macNote("Some of this file is too long to show here. Open it on your Mac to see the rest.", viewport: viewport)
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

    /// What the phone can't show, and the way to the Mac: the task's Handoff (the same dialog as the task page's).
    private func macNote(_ words: String, viewport: CGFloat) -> some View {
        VStack(alignment: .leading, spacing: 6) {
            Text(words)
                .font(.footnote)
                .foregroundStyle(ToolrollTheme.muted)
                .fixedSize(horizontal: false, vertical: true)
            if handoffURL != nil {
                Button { showOpenOnMac = true } label: {
                    Label("Open on your Mac", systemImage: "laptopcomputer")
                        .font(.footnote.weight(.semibold))
                        .foregroundStyle(ToolrollTheme.ink)
                        .frame(minHeight: 44)
                }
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
            Button("Try again") { Task { await review.retry(file: route.file, app: appState, liveRun: route.isLiveRun) } }
                .font(.subheadline.weight(.semibold))
                .foregroundStyle(ToolrollTheme.ink)
                .frame(minHeight: 44)
        }
        .padding(16)
        .frame(width: viewport, alignment: .leading)
    }

    @ViewBuilder
    private func rowView(_ row: DiffRow, viewport: CGFloat) -> some View {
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
                lineView(line)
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
                Task { await review.expand(gap, file: route.file, app: appState) }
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
            .frame(minHeight: 34)
            .frame(maxWidth: .infinity, alignment: .leading)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .disabled(loading)
    }

    private func lineView(_ line: DiffRowLine) -> some View {
        let commented = line.key.flatMap { review.draft(for: $0) } != nil
        return HStack(alignment: .firstTextBaseline, spacing: 6) {
            if dynamicTypeSize.isAccessibilitySize {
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
                .fill(commented ? ToolrollTheme.ink : ToolrollTheme.hairline)
                .frame(width: commented ? 2 : 1)
                .padding(.vertical, -2)

            Text(marker(line.kind))
                .foregroundStyle(markerColor(line.kind))
                .fontWeight(.bold)

            Text(DiffCodeColors.styled(line))
                .fixedSize(horizontal: !wrapLines, vertical: true)
                .frame(maxWidth: .infinity, alignment: .leading)
        }
        .font(.footnote.monospaced())
        .typesettingLanguage(Locale.Language(identifier: "zxx"))
        .padding(.horizontal, 10)
        .padding(.vertical, 2.5)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(Rectangle().fill(background(line.kind)))
        .contentShape(Rectangle())
        .contextMenu {
            if preview == nil || canComment, let n = line.newLine ?? line.oldLine {
                Button("Quote in message") {
                    let quote = DiffReviewEngine.messageQuote(path: route.path, start: n, old: line.newLine == nil, lines: [line.text])
                    if preview != nil {
                        guard addToThread?(quote, "") == true else { addFailed = true; return }
                        addedToMessage = true
                        return
                    }
                    let chat = appState.leadChat
                    chat.open(.task(route.task))
                    chat.draft += (chat.draft.isEmpty ? "" : "\n\n") + quote
                }
            }
        }
        .onTapGesture { comment(on: line) }
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(accessibilityText(line) + (commented ? ", has your comment" : ""))
        .accessibilityActions {
            if canComment, line.key != nil {
                Button(commented ? "Edit comment" : "Comment") { comment(on: line) }
            }
        }
    }

    private func comment(on line: DiffRowLine) {
        guard commenting == nil, sendBackSource == nil, canComment, let key = line.key else { return }
        commenting = CommentTarget(key: key, quote: line.text, kind: line.kind)
    }

    private func commentCard(_ draft: DiffReview.Draft, line: DiffRowLine) -> some View {
        Button {
            guard commenting == nil, sendBackSource == nil else { return }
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
                        Button("Send back") { sendBackSource = list?.source }
                            .buttonStyle(SignalButtonStyle(compact: true))
                            .frame(maxWidth: 170)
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
