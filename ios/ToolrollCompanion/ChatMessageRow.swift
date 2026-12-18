import os
import SwiftUI
import UIKit
import ToolrollCompanionCore
import enum ToolrollShared.ChatReplyWords
import enum ToolrollShared.RelativeTime
import ToolrollSharedUI

/// One message: the person's in a filled bubble on the right with how it's doing, the lead's as plain text across the
/// width with its cards. Long-press: Copy, Share, Select text.
struct ChatMessageRow: View {
    let item: ChatTimelineItem
    let leadName: String
    let onOpenTask: (String) -> Void
    let onOpenOnMac: (String?) -> Void
    var taskLink: (String) -> URL? = { _ in nil }
    let onRetry: (String) -> Void
    var canRetry = false
    let onEdit: (String) -> Void
    let onRemove: (String) -> Void
    let loader: ChatAttachmentLoader
    var onOpenDiff: ((String) -> Void)? = nil
    var onOpenAttachment: (PhoneChatAttachment) -> Void = { _ in }
    var canActOnCards = false
    var actingCards: Set<Int> = []
    var onDirect: ((String) -> Void)?
    var threads: [DirectChatSummary] = []
    var offline = false
    var taskCard: (String) -> ThreadCard? = { _ in nil }
    var onConfirmCard: (Int) -> Void = { _ in }
    var onDismissCard: (Int) -> Void = { _ in }
    var onApproveCard: (PhoneChatCard) -> Void = { _ in }
    var cardOutcomes: [Int: LeadChatModel.CardOutcome] = [:]
    var approvalAsksPasskey = true
    // When the person's message this reply answers was sent: "Worked 1 s" is the time between the two.
    var askedAt: String? = nil
    var canAnswer = false
    var onAnswer: (ChatAsk, String) -> Void = { _, _ in }
    /// Namespace prefix for `ChatMarkdownCache` keys so distinct threads don't collide on numeric message ids.
    var cacheScope = ""
    /// True while this row's text is the actively streaming reply tail (renders plain text until settled).
    var streaming = false
    @State private var selecting = false
    @State private var detailsOpen = false

    // Don't fold a reply out from under someone already reading it.
    @State private var seenHere = false

    var body: some View {
        if case .message(let message) = item, message.earlierUpdate == true, !seenHere {
            DisclosureGroup("Earlier updates") { content }
                .font(.callout)
        } else {
            content.onAppear {
                if case .message(let message) = item, message.automatic == true { seenHere = true }
            }
        }
    }

    @ViewBuilder private var content: some View {
        Group {
            switch item {
            case .message(let message) where message.role == .operatorRole:
                VStack(alignment: .trailing, spacing: 6) {
                    if !message.attachments.isEmpty {
                        ChatAttachmentGroup(attachments: message.attachments, loader: loader, alignment: .trailing, onOpen: onOpenAttachment)
                            .frame(maxWidth: .infinity, alignment: .trailing)
                    }
                    OperatorBubble(text: message.text, status: DeliveryWords.of(message.delivery))
                        .contextMenu { if !message.text.isEmpty { textMenu(message.text) } }
                }
            case .message(let message):
                VStack(alignment: .leading, spacing: 10) {
                    ReplyHeader(leadName: message.updateTitle ?? (message.automatic == true ? "Automatic update" : leadName),
                                sentAt: message.createdAt.isEmpty ? nil : RelativeTime.date(message.createdAt),
                                activity: message.activity, details: message.details,
                                askedAt: (message.automatic == true || askedAt == nil) ? nil : RelativeTime.date(askedAt),
                                detailsOpen: $detailsOpen)
                    ReplyText(text: message.text,
                              messageId: cacheScope.isEmpty ? item.id : "\(cacheScope):\(item.id)",
                              streaming: streaming)
                    if message.truncated {
                        Text("This reply is too long to show here in full.")
                            .font(.footnote)
                            .foregroundStyle(ToolrollTheme.muted)
                    }
                    if !message.attachments.isEmpty {
                        ChatAttachmentGroup(attachments: message.attachments, loader: loader, alignment: .leading, onOpen: onOpenAttachment)
                    }
                    ForEach(message.visibleCards.filter { !$0.opensTask }) { card in
                        proposal(card)
                    }
                    let shortcuts = message.visibleCards.filter(\.opensTask)
                    if !shortcuts.isEmpty {
                        ChatTaskList(cards: shortcuts, taskLink: taskLink, onOpenTask: onOpenTask, taskCard: taskCard)
                    }
                    if let ask = message.ask {
                        ChatAskCard(ask: ask, leadName: leadName, enabled: canAnswer) { onAnswer(ask, $0) }
                    }
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                .contentShape(Rectangle())
                .contextMenu {
                    if let onOpenDiff {
                        Button("Open diff") { onOpenDiff(message.text) }
                    }
                    textMenu(message.text)
                }
                .accessibilityElement(children: .contain)
                .accessibilityLabel(message.automatic == true ? "Automatic update" : "\(leadName) said")
            case .pending(let entry):
                VStack(alignment: .trailing, spacing: 2) {
                    if !entry.attachments.isEmpty {
                        ChatAttachmentGroup(attachments: entry.attachments.map(\.asMessageAttachment), loader: loader, alignment: .trailing, onOpen: onOpenAttachment)
                            .frame(maxWidth: .infinity, alignment: .trailing)
                            .padding(.bottom, 4)
                    }
                    OperatorBubble(text: entry.text, status: DeliveryWords.of(entry.state))
                        .contextMenu {
                            textMenu(entry.text)
                            if entry.isRefused {
                                Button { onRetry(entry.key) } label: { Label("Retry", systemImage: "arrow.clockwise") }
                                    .disabled(!canRetry)
                                Button { onEdit(entry.key) } label: { Label("Edit", systemImage: "pencil") }
                            }
                            if entry.isRefused || entry.state == .unconfirmed {
                                Button(role: .destructive) { onRemove(entry.key) } label: { Label("Remove", systemImage: "trash") }
                            }
                        }
                    if entry.isRefused {
                        CardActionRow {
                            Button("Edit") { onEdit(entry.key) }.buttonStyle(ThemeButtonStyle(.secondary))
                            Button("Retry") { onRetry(entry.key) }
                                .disabled(!canRetry)
                                .accessibilityHint("Sends this message again")
                        }
                    } else if entry.state == .unconfirmed {
                        Button("Remove") { onRemove(entry.key) }.buttonStyle(ThemeButtonStyle(.stop))
                    }
                }
            }
        }
        .fullScreenCover(isPresented: $selecting) {
            SelectTextViewer(text: plainText)
        }
    }

    @ViewBuilder private func proposal(_ card: PhoneChatCard) -> some View {
        if let direct = card.direct, let id = direct.threadId, let onDirect,
           !direct.reply || direct.message != nil,
           let item = threads.first(where: { $0.id == id }) {
            if direct.reply, let text = direct.message {
                OperatorBubble(text: text, status: nil)

                if direct.receipt == nil || ["held", "failed", "stopped"].contains(direct.receipt ?? "") {
                    if let problem = card.note { Text(problem).font(.footnote) }
                    else { MessageReceipt(state: direct.receipt, agent: direct.agent ?? item.agent) }
                    Button("Open thread") { onDirect(id) }.buttonStyle(ThemeButtonStyle(.secondary))
                } else {
                    Button { onDirect(id) } label: {
                        MessageReceipt(state: direct.receipt, agent: direct.agent ?? item.agent).frame(minHeight: 44)
                    }.buttonStyle(.plain).accessibilityHint("Open thread")
                }
            } else {
                LiveThreadCard(card: ThreadCard(item), offline: offline) { onDirect(id) }
                    .padding(14)
                    .card(radius: 22)
            }
        } else {
            ChatCardView(card: card, canAct: canActOnCards, inFlight: actingCards.contains(card.id),
                         outcome: cardOutcomes[card.id], approvalAsksPasskey: approvalAsksPasskey,
                         onOpenTask: onOpenTask, onOpenOnMac: onOpenOnMac, taskLink: taskLink, onDirect: onDirect,
                         onConfirm: { onConfirmCard(card.id) }, onDismiss: { onDismissCard(card.id) },
                         onApprove: { onApproveCard(card) })
        }
    }

    private var plainText: String {
        switch item {
        case .message(let message): return message.text
        case .pending(let entry): return entry.text
        }
    }

    @ViewBuilder
    private func textMenu(_ text: String) -> some View {
        Button { UIPasteboard.general.string = text } label: { Label("Copy", systemImage: "doc.on.doc") }
        ShareLink(item: text) { Label("Share", systemImage: "square.and.arrow.up") }
        Button { selecting = true } label: { Label("Select text", systemImage: "selection.pin.in.out") }
    }
}

// The lead's row header, the web's word for word: its mark and name, the time, then how long it worked with the counts
// behind Details; the cache share is never shown to a person.
private struct ReplyHeader: View {
    let leadName: String
    let sentAt: Date?
    let activity: String?
    let details: [String]?
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    let askedAt: Date?
    @Binding var detailsOpen: Bool

    var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            HStack(spacing: 8) {
                AgentFace(agent: leadName, status: .fine, size: 24, badge: false)
                Text(leadName)
                    .font(.subheadline.weight(.semibold))
                    .foregroundStyle(ToolrollTheme.ink)
                if let sentAt {
                    Text(sentAt, style: .time)
                        .font(.caption)
                        .foregroundStyle(ToolrollTheme.muted)
                }
            }
            if let counts = ChatReplyWords.counts(activity) {
                VStack(alignment: .leading, spacing: 3) {
                    HStack(alignment: .firstTextBaseline, spacing: 10) {
                        Text(ChatReplyWords.workedLine(replyAt: sentAt, askedAt: askedAt))
                        Button {
                            withAnimation(reduceMotion ? nil : .easeOut(duration: 0.16)) { detailsOpen.toggle() }
                        } label: {
                            HStack(spacing: 3) {
                                Text("Details")
                                Image(systemName: "chevron.right")
                                    .font(.caption2.weight(.semibold))
                                    .rotationEffect(.degrees(detailsOpen ? 90 : 0))
                            }
                            .contentShape(Rectangle())
                        }
                        .buttonStyle(.plain)
                        .accessibilityLabel(detailsOpen ? "Hide details" : "Details")
                        .accessibilityValue(counts)
                    }
                    if detailsOpen {
                        Text(counts)
                        ForEach(Array((details ?? []).enumerated()), id: \.offset) { _, line in
                            Text(line).fixedSize(horizontal: false, vertical: true)
                        }
                    }
                }
                .font(.caption)
                .foregroundStyle(ToolrollTheme.muted)
            }
        }
        .accessibilityElement(children: .combine)
    }
}

/// The Lead's question, in the same card a task's question uses. Once answered, only its words stay.
private struct ChatAskCard: View {
    let ask: ChatAsk
    let leadName: String
    let enabled: Bool
    let answer: (String) -> Void

    var body: some View {
        if ask.open {
            VStack(alignment: .leading, spacing: 14) {
                HStack(spacing: 12) {
                    AgentFace(agent: leadName, status: .asking, size: 44)
                    Text("\(leadName) needs your answer").font(.headline)
                }
                Text(verbatim: ask.question).font(.title3.bold()).accessibilityAddTraits(.isHeader)
                QuestionAnswers(ask.options.enumerated().map {
                    .init(String($0.offset), $0.element, "", recommended: false, irreversible: false)
                }, direct: true) { id in
                    if let index = Int(id), ask.options.indices.contains(index) { answer(ask.options[index]) }
                }
                .id(ask.turn)
                .disabled(!enabled)
                Text("Or type your own answer below.").font(.subheadline).foregroundStyle(Color.primary.opacity(0.74))
            }
            .fixedSize(horizontal: false, vertical: true)
            .padding(18)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(DesignTokens.surfaceQuestion, in: RoundedRectangle(cornerRadius: DesignTokens.radiusComposerPhone))
            .accessibilityElement(children: .contain)
            .accessibilityIdentifier("chat.question")
        } else {
            Text(verbatim: ask.question)
                .font(.body.weight(.semibold))
                .foregroundStyle(ToolrollTheme.ink)
                .fixedSize(horizontal: false, vertical: true)
        }
    }
}

private extension ChatOutboxEntry {
    var isRefused: Bool {
        if case .notSent = state { return true }
        return false
    }
}

/// How a sent message is doing, in words for the bubble and for VoiceOver.
struct DeliveryWords: Equatable {
    let shown: String
    let spoken: String
    var isProblem = false
    var isWorking = false

    static func of(_ delivery: ChatDelivery?) -> DeliveryWords? {
        guard let delivery else { return nil }
        switch delivery.state {
        case .saved:
            return DeliveryWords(shown: "Saved on your Mac", spoken: "Saved on your Mac")
        case .waiting:
            let detail = delivery.detail ?? "your earlier message is still running"
            return DeliveryWords(shown: "Waiting", spoken: "Waiting: \(detail)", isWorking: true)
        case .replying, .answered, .other:
            return nil
        case .notSent:
            let reason = delivery.detail ?? "It was not sent."
            return DeliveryWords(shown: "Not sent · \(reason)", spoken: "Not sent: \(reason)", isProblem: true)
        case .uncertain:
            let detail = delivery.detail ?? "Couldn't confirm — check the conversation"
            return DeliveryWords(shown: detail, spoken: detail, isProblem: true)
        }
    }

    static func of(_ state: ChatOutboxEntry.State) -> DeliveryWords {
        switch state {
        case .sending:
            return DeliveryWords(shown: "Sending…", spoken: "Sending", isWorking: true)
        case .saved(_, let delivery):
            return of(delivery) ?? DeliveryWords(shown: "Saved on your Mac", spoken: "Saved on your Mac")
        case .notSent(let reason):
            return DeliveryWords(shown: "Not sent · \(reason)", spoken: "Not sent: \(reason)", isProblem: true)
        case .unconfirmed:
            return DeliveryWords(shown: "Couldn't confirm — check the conversation", spoken: "Couldn't confirm. Check the conversation.", isProblem: true)
        }
    }
}

struct OperatorBubble: View {
    let text: String
    let status: DeliveryWords?
    @Environment(\.self) private var env

    var body: some View {
        VStack(alignment: .trailing, spacing: 4) {
            if !text.isEmpty {
                Text(text)
                    .font(.body)
                    .foregroundStyle(ToolrollTheme.ink)
                    .padding(.horizontal, 14)
                    .padding(.vertical, 10)
                    .background(env.toolrollAppearance.model.value.palette.sentMessageFill(in: env),
                                in: RoundedRectangle(cornerRadius: 18, style: .continuous))
                    .fixedSize(horizontal: false, vertical: true)
            }
            if let status {
                HStack(spacing: 5) {
                    if status.isProblem {
                        Image(systemName: "exclamationmark.circle").accessibilityHidden(true)
                    }
                    Text(status.shown)
                        .multilineTextAlignment(.trailing)
                        .fixedSize(horizontal: false, vertical: true)
                }
                .font(.caption)
                .foregroundStyle(status.isProblem ? ToolrollTheme.danger : ToolrollTheme.muted)
            }
        }
        .frame(maxWidth: .infinity, alignment: .trailing)
        .padding(.leading, 48)
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(text.isEmpty ? "You sent attachments" : "You said: \(text)")
        .accessibilityValue(status?.spoken ?? "")
    }
}

/// The lead's words: prose with inline markdown (links never tappable), code in its own block with Copy.
/// Actively streaming tails render plain text (skipping full Markdown/autolink parsing) until the turn settles;
/// settled messages read pre-parsed blocks from `ChatMarkdownCache` and parse cache misses off the main render pass.
struct ReplyText: View {
    private static let signposter = OSSignposter(subsystem: "dev.toolroll.ios", category: "ChatRender")

    let text: String
    let messageId: String
    let streaming: Bool
    let font: Font
    private let cache: ChatMarkdownCache
    private let cacheKey: ChatMarkdownCache.Key?
    private let initialBlocks: [ChatMarkdownCache.ParsedBlock]?
    private struct ParseTaskID: Equatable {
        let key: ChatMarkdownCache.Key?
        let text: String
        let streaming: Bool
    }

    @State private var loaded: (key: ChatMarkdownCache.Key, text: String, blocks: [ChatMarkdownCache.ParsedBlock])?

    init(
        text: String,
        messageId: String = "",
        streaming: Bool = false,
        font: Font = .body,
        cache: ChatMarkdownCache = .shared
    ) {
        self.text = text
        self.messageId = messageId
        self.streaming = streaming
        self.font = font
        self.cache = cache
        if streaming || text.isEmpty {
            self.cacheKey = nil
            self.initialBlocks = nil
        } else {
            let key = ChatMarkdownCache.Key(messageId: messageId, text: text)
            self.cacheKey = key
            self.initialBlocks = cache.cached(key: key, text: text)
        }
    }

    var body: some View {
        Group {
            if streaming {
                plainText
            } else if let blocks = resolvedBlocks {
                VStack(alignment: .leading, spacing: 10) {
                    ForEach(Array(blocks.enumerated()), id: \.offset) { _, block in
                        switch block {
                        case .prose(let prose):
                            Text(prose)
                                .font(font)
                                .foregroundStyle(ToolrollTheme.ink)
                                .fixedSize(horizontal: false, vertical: true)
                                .frame(maxWidth: .infinity, alignment: .leading)
                        case .code(let language, let code):
                            CodeBlock(language: language, code: code)
                        }
                    }
                }
            } else {
                plainText
            }
        }
        // New words appear in place. A crossfade of the whole block ghosts the old lines while the text reflows, so a
        // streaming reply never animates its text; the Writing row's bars carry the motion (and honour Reduce Motion).
        .transaction { $0.animation = nil }
        .discardingLinks()
        .task(id: parseTaskID) {
            guard let key = cacheKey, !streaming, !text.isEmpty else { return }
            if initialBlocks != nil || (loaded?.key == key && loaded?.text == text) { return }
            let state = Self.signposter.beginInterval("MarkdownParse")
            let parsed = await cache.parseAndCache(key: key, text: text)
            Self.signposter.endInterval("MarkdownParse", state)
            guard !Task.isCancelled else { return }
            loaded = (key, text, parsed)
        }
    }

    private var parseTaskID: ParseTaskID {
        ParseTaskID(key: streaming ? nil : cacheKey, text: streaming ? "" : text, streaming: streaming)
    }

    private var resolvedBlocks: [ChatMarkdownCache.ParsedBlock]? {
        guard let key = cacheKey else { return nil }
        if let loaded, loaded.key == key, loaded.text == text { return loaded.blocks }
        return initialBlocks
    }

    private var plainText: some View {
        Text(verbatim: text)
            .font(font)
            .foregroundStyle(ToolrollTheme.ink)
            .fixedSize(horizontal: false, vertical: true)
            .frame(maxWidth: .infinity, alignment: .leading)
    }
}

private struct CodeBlock: View {
    let language: String?
    let code: String
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize
    @State private var copied = 0

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            HStack {
                if let language {
                    Text(language)
                        .font(.caption.monospaced())
                        .foregroundStyle(ToolrollTheme.terminalMuted)
                }
                Spacer()
                Button {
                    UIPasteboard.general.string = code
                    copied += 1
                } label: {
                    Label(copied > 0 ? "Copied" : "Copy", systemImage: copied > 0 ? "checkmark" : "doc.on.doc")
                        .font(.caption.weight(.medium))
                        .foregroundStyle(ToolrollTheme.terminalInk)
                        .frame(minHeight: 32)
                }
                .buttonStyle(.plain)
                .accessibilityLabel("Copy code")
            }
            .padding(.horizontal, 12)
            .padding(.top, 4)
            Group {
                // At accessibility sizes code wraps instead of scrolling sideways.
                if dynamicTypeSize.isAccessibilitySize {
                    codeText.fixedSize(horizontal: false, vertical: true)
                } else {
                    ScrollView(.horizontal, showsIndicators: false) { codeText.fixedSize() }
                }
            }
            .padding(.horizontal, 12)
            .padding(.bottom, 12)
        }
        .terminalCard(radius: 10)
        .sensoryFeedback(.success, trigger: copied)
    }

    private var codeText: some View {
        Text(code)
            .font(.system(.footnote, design: .monospaced))
            .foregroundStyle(ToolrollTheme.terminalInk)
            .textSelection(.enabled)
    }
}

/// The running reply: what the lead is doing now, the tools it used in plain words, and the text so far.
struct StreamingReply: View {
    @Environment(\.toolrollAppearance) private var appearance
    let snapshot: ChatTurnSnapshot?
    let leadName: String

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            HStack(spacing: 8) {
                LivePulseBars(color: appearance.signal, height: 11)
                TimelineView(.periodic(from: .now, by: 1)) { tick in
                    Text(ChatReplyWords.timedStatus(statusWords, started: snapshot?.stepStartedAt, now: tick.date, minimumSeconds: 3))
                        .font(.subheadline)
                        .monospacedDigit()
                        .foregroundStyle(ToolrollTheme.muted)
                        .fixedSize(horizontal: false, vertical: true)
                }
            }
            .accessibilityElement(children: .ignore)
            .accessibilityLabel("\(leadName) is replying. \(statusWords)")
            if let tools = snapshot?.tools.filter({ $0.state != "running" }), !tools.isEmpty {
                VStack(alignment: .leading, spacing: 6) {
                    ForEach(Array(tools.suffix(6).enumerated()), id: \.offset) { _, tool in
                        HStack(spacing: 8) {
                            toolIcon(tool.state)
                                .frame(width: 16)
                            Text(tool.label)
                                .font(.footnote)
                                .foregroundStyle(ToolrollTheme.body)
                                .fixedSize(horizontal: false, vertical: true)
                        }
                        .accessibilityElement(children: .combine)
                        .accessibilityLabel("\(tool.label), \(toolWord(tool.state))")
                    }
                }
            }
            if let text = snapshot?.text, !text.isEmpty {
                ReplyText(text: text, streaming: true)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    private var statusWords: String {
        guard let snapshot else { return "Thinking…" }
        if !snapshot.status.isEmpty { return snapshot.status.replacingOccurrences(of: #" · Step [0-9]+$"#, with: "", options: .regularExpression) }
        return snapshot.phase == "writing" ? "Writing…" : "Thinking…"
    }

    @ViewBuilder
    private func toolIcon(_ state: String) -> some View {
        switch state {
        case "succeeded":
            Image(systemName: "checkmark").font(.caption.weight(.semibold)).foregroundStyle(ToolrollTheme.success).accessibilityHidden(true)
        case "failed":
            Image(systemName: "xmark").font(.caption.weight(.semibold)).foregroundStyle(ToolrollTheme.danger).accessibilityHidden(true)
        default:
            ProgressView().controlSize(.mini).accessibilityHidden(true)
        }
    }

    private func toolWord(_ state: String) -> String {
        switch state {
        case "succeeded": return "done"
        case "failed": return "didn't work"
        default: return "running"
        }
    }
}

/// Select part of a message (iOS text selection on the whole text).
private struct SelectTextViewer: View {
    let text: String
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        NavigationStack {
            ScrollView {
                Text(text)
                    .font(.body)
                    .foregroundStyle(ToolrollTheme.ink)
                    .textSelection(.enabled)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .padding(20)
            }
            .background(ToolrollTheme.paper.ignoresSafeArea())
            .navigationTitle("Select text")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .confirmationAction) { Button("Done") { dismiss() } }
            }
        }
    }
}
