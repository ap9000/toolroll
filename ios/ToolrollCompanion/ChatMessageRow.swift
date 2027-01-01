import os
import SafariServices
import SwiftUI
import UIKit
import ToolrollCompanionCore
import enum ToolrollShared.ChatReplyWords
import struct ToolrollShared.LeadTaskMention
import struct ToolrollShared.LeadWorkCall
import enum ToolrollShared.LeadWorkPart
import enum ToolrollShared.RelativeTime
import ToolrollSharedUI

/// One message: the person's in a filled bubble on the right with how it's doing, the lead's as plain text across the
/// width with its cards. Long-press: Copy, Share, Select text.
struct ChatMessageRow: View, Equatable {
    let item: ChatTimelineItem
    let leadName: String
    let onOpenTask: (String) -> Void
    var onOpenMention: ((LeadTaskMention, Bool) -> Void)?
    var visibleUpdates: Binding<Set<Int>>?
    var onDestination: (PhoneChatDestination?) -> Void = { _ in }
    var chatLink: URL?
    var consoleURL: String?
    private func taskLink(_ task: String) -> URL? { CompanionHandoff.taskURL(consoleUrl: consoleURL, taskId: task) }
    let onRetry: (String) -> Void
    // Only rows with an action should observe changes in the model's action availability.
    var lead: LeadChatModel? = nil
    private var canRetry: Bool { lead?.canRetry == true }
    let onEdit: (String) -> Void
    let onRemove: (String) -> Void
    /// Takes back a message the lead has not read yet.
    var onRemoveWaiting: ((Int) -> Void)? = nil
    let loader: ChatAttachmentLoader
    var onOpenDiff: ((String) -> Void)? = nil
    var onOpenAttachment: (PhoneChatAttachment) -> Void = { _ in }
    private var canActOnCards: Bool {
        guard let lead else { return false }
        return lead.canActOnCards && !lead.thread.isPast
    }
    var actingCards: Set<Int> = []
    var onDirect: ((String) -> Void)?
    var threads: [DirectChatSummary] = []
    var offline = false
    var proposalView: ((PhoneChatCard) -> AnyView)?
    var onWorkflow: ((PhoneChatCard) -> Void)? = nil
    var onConfirmCard: (Int) -> Void = { _ in }
    var onDismissCard: (Int) -> Void = { _ in }
    var onApproveCard: (PhoneChatCard) -> Void = { _ in }
    var cardOutcomes: [Int: LeadChatModel.CardOutcome] = [:]
    var approvalAsksPasskey = true
    // When the person's message this reply answers was sent: "Worked 1 s" is the time between the two.
    var askedAt: String? = nil
    private func canAnswer(_ ask: ChatAsk) -> Bool {
        guard let lead else { return false }
        return lead.canSendNow && !lead.thread.isPast && !lead.answered(ask)
    }
    var onAnswer: (ChatAsk, String) -> Void = { _, _ in }
    /// Namespace prefix for `ChatMarkdownCache` keys so distinct threads don't collide on numeric message ids.
    var cacheScope = ""
    /// True while this row's text is the actively streaming reply tail (renders plain text until settled).
    var streaming = false
    /// The live row below says how this send is doing: "Sending" and "Saved" would only push it down and back.
    var liveRowFollows = false
    @State private var selecting = false
    @State private var detailsOpen = false

    // Don't fold a reply out from under someone already reading it.
    @State private var seenHere = false
    @State private var expandedHere = false

    nonisolated static func == (lhs: Self, rhs: Self) -> Bool {
        lhs.item == rhs.item
            && lhs.leadName == rhs.leadName
            && lhs.chatLink == rhs.chatLink
            && lhs.consoleURL == rhs.consoleURL
            && lhs.lead === rhs.lead
            && (lhs.onRemoveWaiting != nil) == (rhs.onRemoveWaiting != nil)
            && lhs.loader === rhs.loader
            && (lhs.onOpenDiff != nil) == (rhs.onOpenDiff != nil)
            && lhs.actingCards == rhs.actingCards
            && (lhs.onDirect != nil) == (rhs.onDirect != nil)
            && lhs.threads == rhs.threads
            && lhs.offline == rhs.offline
            && (lhs.onWorkflow != nil) == (rhs.onWorkflow != nil)
            && lhs.cardOutcomes == rhs.cardOutcomes
            && lhs.approvalAsksPasskey == rhs.approvalAsksPasskey
            && lhs.askedAt == rhs.askedAt
            && lhs.cacheScope == rhs.cacheScope
            && lhs.streaming == rhs.streaming
            && lhs.liveRowFollows == rhs.liveRowFollows
    }

    var body: some View {
        let _ = {
            #if DEBUG
            DebugScrollBenchMetrics.recordRedraw("ChatMessageRow")
            #endif
        }()
        if case .message(let message) = item, let fold = message.work?.fold,
           message.cards.isEmpty, message.attachments.isEmpty, message.ask == nil {
            WorkFold(id: "\(cacheScope):\(item.id)", label: fold, time: RelativeTime.date(message.createdAt)) {
                ReplyText(text: message.text, messageId: "\(cacheScope):\(item.id)", font: .footnote, spacedParagraphs: true)
                if !streaming && !message.truncated && message.text.contains("://") { ReplySources(text: message.text) }
            }
            .contextMenu { textMenu(message.text) }
            .fullScreenCover(isPresented: $selecting) { SelectTextViewer(text: plainText) }
        } else if case .message(let message) = item, message.earlierUpdate == true, !seenHere {
            DisclosureGroup("Earlier updates", isExpanded: $expandedHere) { content }
                .onChange(of: expandedHere) { _, expanded in
                    if expanded { visibleUpdates?.wrappedValue.insert(message.id) }
                    else { visibleUpdates?.wrappedValue.remove(message.id) }
                }
                .font(.callout)
        } else {
            content.onAppear {
                if case .message(let message) = item, message.automatic == true {
                    seenHere = true
                    visibleUpdates?.wrappedValue.insert(message.id)
                }
            }
        }
    }

    @ViewBuilder private var content: some View {
        Group {
            switch item {
            case .message(let message) where message.role == .operatorRole:
                VStack(alignment: .trailing, spacing: 6) {
                    if let receipt = message.crew?.receipt ?? message.setup?.receipt { Text(receipt).font(.footnote).foregroundStyle(DesignTokens.textSecondaryOpaque) }
                    if !message.attachments.isEmpty {
                        ChatAttachmentGroup(attachments: message.attachments, loader: loader, alignment: .trailing, onOpen: onOpenAttachment)
                            .frame(maxWidth: .infinity, alignment: .trailing)
                    }
                    OperatorBubble(text: message.text, status: liveRowFollows ? nil : DeliveryWords.of(message.delivery),
                                   onRemove: message.delivery?.state == .waiting ? onRemoveWaiting.map { remove in { remove(message.id) } } : nil)
                        .contextMenu { if !message.text.isEmpty { textMenu(message.text) } }
                }
            case .message(let message):
                let split = ChatReplyWords.splitStoppedNotice(message.text)
                let hasAnswerContent = !split.body.isEmpty || message.truncated || !message.attachments.isEmpty
                    || !message.visibleCards.isEmpty || message.ask != nil
                Group {
                    if let work = message.work {
                        VStack(alignment: .leading, spacing: WorkRow.gap) {
                            // An ordinary answer needs no name: the person's bubble and full-width words tell them apart.
                            if message.automatic == true { header(message, counts: false) }
                            WorkParts(parts: work.parts, messageId: textKey, showSources: !streaming && !message.truncated)
                            if hasAnswerContent {
                                VStack(alignment: .leading, spacing: 10) { answer(message, bodyText: split.body) }.geometryGroup()
                            }
                            if let stopped = split.stoppedNotice {
                                Text(stopped)
                                    .font(.subheadline)
                                    .foregroundStyle(ToolrollTheme.muted)
                                    .fixedSize(horizontal: false, vertical: true)
                                    .accessibilityIdentifier("chat.stoppedNotice")
                            } else if !work.parts.isEmpty, let ms = work.ms {
                                Text("Worked for \(ChatWork.time(seconds: ms / 1000))")
                                    .font(.subheadline)
                                    .monospacedDigit()
                                    .foregroundStyle(ToolrollTheme.muted)
                                    .frame(minHeight: WorkRow.height)
                            }
                        }
                    } else {
                        VStack(alignment: .leading, spacing: 10) {
                            header(message, counts: true)
                            if hasAnswerContent {
                                answer(message, bodyText: split.body)
                            }
                            if let stopped = split.stoppedNotice {
                                Text(stopped)
                                    .font(.subheadline)
                                    .foregroundStyle(ToolrollTheme.muted)
                                    .fixedSize(horizontal: false, vertical: true)
                                    .accessibilityIdentifier("chat.stoppedNotice")
                            }
                        }
                    }
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                .contentShape(Rectangle())
                .contextMenu {
                    if let onOpenDiff {
                        Button("Open diff") { onOpenDiff(message.text) }
                    }
                    if message.work != nil, message.automatic != true, let sent = RelativeTime.date(message.createdAt) {
                        Section(sent.formatted(date: .abbreviated, time: .shortened)) { textMenu(message.text) }
                    } else {
                        textMenu(message.text)
                    }
                }
                .accessibilityElement(children: .contain)
                .accessibilityLabel(message.automatic == true ? "Automatic update" : "\(leadName) said")
            case .pending(let entry):
                VStack(alignment: .trailing, spacing: 2) {
                    if let receipt = entry.crew?.receipt ?? entry.setup?.setup.receipt { Text(receipt).font(.footnote).foregroundStyle(DesignTokens.textSecondaryOpaque) }
                    if !entry.attachments.isEmpty {
                        ChatAttachmentGroup(attachments: entry.attachments.map(\.asMessageAttachment), loader: loader, alignment: .trailing, onOpen: onOpenAttachment)
                            .frame(maxWidth: .infinity, alignment: .trailing)
                            .padding(.bottom, 4)
                    }
                    OperatorBubble(text: entry.text, status: liveRowFollows ? nil : DeliveryWords.of(entry.state))
                        .contextMenu {
                            if !entry.isDropped { textMenu(entry.text) }
                            if entry.isRefused, !entry.isDropped {
                                Button { onRetry(entry.key) } label: { Label("Retry", systemImage: "arrow.clockwise") }
                                    .disabled(!canRetry)
                                Button { onEdit(entry.key) } label: { Label("Edit", systemImage: "pencil") }
                            }
                            if entry.isRefused || entry.state == .unconfirmed {
                                Button(role: .destructive) { onRemove(entry.key) } label: { Label("Remove", systemImage: "trash") }
                            }
                        }
                    if entry.isRefused, !entry.isDropped {
                        CardActionRow {
                            Button("Edit") { onEdit(entry.key) }.buttonStyle(ThemeButtonStyle(.secondary))
                            Button("Retry") { onRetry(entry.key) }
                                .disabled(!canRetry)
                                .accessibilityHint("Sends this message again")
                        }
                    } else if entry.isRefused || entry.state == .unconfirmed {
                        Button("Remove") { onRemove(entry.key) }.buttonStyle(ThemeButtonStyle(.stop))
                    }
                }
            }
        }
        .fullScreenCover(isPresented: $selecting) {
            SelectTextViewer(text: plainText)
        }
    }

    private var textKey: String { cacheScope.isEmpty ? item.id : "\(cacheScope):\(item.id)" }

    private func header(_ message: PhoneChatMessage, counts: Bool) -> some View {
        ReplyHeader(leadName: message.updateTitle ?? (message.automatic == true ? "Automatic update" : leadName),
                    sentAt: message.createdAt.isEmpty ? nil : RelativeTime.date(message.createdAt),
                    activity: counts ? message.activity : nil, details: message.details,
                    askedAt: (message.automatic == true || askedAt == nil) ? nil : RelativeTime.date(askedAt),
                    detailsOpen: $detailsOpen)
    }

    /// The answer's words and what came with them.
    @ViewBuilder private func answer(_ message: PhoneChatMessage, bodyText: String) -> some View {
        if !bodyText.isEmpty {
            ReplyText(text: bodyText, messageId: textKey, streaming: streaming, spacedParagraphs: message.work != nil)
        }
        if !streaming && !message.truncated && bodyText.contains("://") {
            ReplySources(text: bodyText)
        }
        if message.truncated {
            Text("This reply is too long to show here in full.")
                .font(.footnote)
                .foregroundStyle(ToolrollTheme.muted)
        }
        if !message.attachments.isEmpty {
            ChatAttachmentGroup(attachments: message.attachments, loader: loader, alignment: .leading, onOpen: onOpenAttachment)
        }
        let told = message.visibleCards.compactMap { card in card.sent.map { LeadSentCard(id: card.id, sent: $0, stopped: card.crew?.stopped == true) } }
        if !told.isEmpty { LeadSentList(told, open: onOpenTask) }
        ForEach(message.visibleCards.filter { $0.taskMention == nil && $0.sent == nil }) { card in
            proposal(card)
        }
        let shortcuts = message.taskShortcuts.compactMap(\.taskMention)
        if !shortcuts.isEmpty {
            ChatTaskList(cards: shortcuts, taskLink: taskLink) { item, active in
                if let onOpenMention { onOpenMention(item, active) } else { onOpenTask(item.task) }
            }
        }
        if let ask = message.ask {
            let isDockedAsk = lead?.activeAsk?.turn == ask.turn
            ChatAskCard(ask: ask, leadName: leadName, enabled: canAnswer(ask), isDockedAsk: isDockedAsk) { onAnswer(ask, $0) }
        }
    }

    @ViewBuilder private func proposal(_ card: PhoneChatCard) -> some View {
        if card.workflow, card.workflowDraft != nil, let proposalView {
            proposalView(card).disabled(!canActOnCards && !offline)
        } else if card.workflow, let onWorkflow {
            Button { onWorkflow(card) } label: { LeadPageLabel(.workflow(card.id, title: card.label)) }
                .buttonStyle(.plain)
                .accessibilityIdentifier("lead.workflow.\(card.id)")
                .disabled(!canActOnCards)
            if case .refused(let words)? = cardOutcomes[card.id], card.showsTapRefusal {
                Text(verbatim: words).font(.footnote).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
            }
        } else if let direct = card.direct, let id = direct.threadId, let onDirect,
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
                    .equatable()
                    .padding(14)
                    .card(radius: 22)
            }
        } else {
            ChatCardView(card: card, canAct: canActOnCards, inFlight: actingCards.contains(card.id),
                         outcome: cardOutcomes[card.id], approvalAsksPasskey: approvalAsksPasskey,
                         onOpenTask: onOpenTask, onDestination: onDestination, chatLink: chatLink, taskLink: taskLink, onDirect: onDirect,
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

/// The Lead's question in the transcript. The latest open question docks above the composer in
/// `QuestionDockTray`; any older open question still renders its options inline so it never points
/// to a dock belonging to a newer question.
private struct ChatAskCard: View {
    let ask: ChatAsk
    let leadName: String
    let enabled: Bool
    let isDockedAsk: Bool
    let answer: (String) -> Void

    var body: some View {
        if ask.open && !isDockedAsk {
            VStack(alignment: .leading, spacing: DesignTokens.spaceMd) {
                HStack(spacing: DesignTokens.spaceSm) {
                    AgentFace(agent: leadName, status: .asking, size: 36)
                    Text("\(leadName) needs your answer").font(DesignTokens.typeHeadline)
                }
                Text(verbatim: ask.question)
                    .font(DesignTokens.typeBody.weight(.semibold))
                    .foregroundStyle(ToolrollTheme.ink)
                    .fixedSize(horizontal: false, vertical: true)
                    .accessibilityAddTraits(.isHeader)
                QuestionAnswers(ask.options.enumerated().map {
                    let parsed = InlineOptionText.parse($0.element)
                    return .init(String($0.offset), parsed.label, "", recommended: parsed.recommended, irreversible: false)
                }, direct: true) { id in
                    if let index = Int(id), ask.options.indices.contains(index) { answer(ask.options[index]) }
                }
                .id(ask.turn)
                .disabled(!enabled)
            }
            .padding(DesignTokens.spaceLg)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(DesignTokens.surfaceQuestion, in: RoundedRectangle(cornerRadius: DesignTokens.Radius.card, style: .continuous))
            .accessibilityElement(children: .contain)
        } else {
            VStack(alignment: .leading, spacing: 6) {
                Text(verbatim: ask.question)
                    .font(.body.weight(.semibold))
                    .foregroundStyle(ToolrollTheme.ink)
                    .fixedSize(horizontal: false, vertical: true)
                if ask.open && enabled && isDockedAsk {
                    HStack(spacing: 6) {
                        Circle()
                            .fill(DesignTokens.statusNeeds)
                            .frame(width: 6, height: 6)
                            .accessibilityHidden(true)
                        Text("Choose an option below or reply directly.")
                            .font(.footnote)
                            .foregroundStyle(ToolrollTheme.muted)
                    }
                }
            }
            .accessibilityElement(children: .combine)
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
            let words = ChatReplyWords.waitingDeliveryWords(delivery.detail)
            return DeliveryWords(shown: words, spoken: words, isWorking: true)
        case .replying, .answered, .stopped, .other:
            return nil
        case .notSent:
            let words = ChatReplyWords.notSentDeliveryWords(delivery.detail)
            return DeliveryWords(shown: words.shown, spoken: words.spoken, isProblem: true)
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
            let words = ChatReplyWords.notSentDeliveryWords(reason)
            return DeliveryWords(shown: words.shown, spoken: words.spoken, isProblem: true)
        case .unconfirmed:
            return DeliveryWords(shown: "Couldn't confirm — check the conversation", spoken: "Couldn't confirm. Check the conversation.", isProblem: true)
        }
    }
}

struct OperatorBubble: View {
    let text: String
    let status: DeliveryWords?
    var onRemove: (() -> Void)? = nil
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
                    if let onRemove {
                        // The words stay caption-sized; the target around them is 44 points tall.
                        Button(action: onRemove) {
                            Text("Remove").fontWeight(.semibold).padding(.leading, 7).padding(.vertical, 15).contentShape(Rectangle())
                        }
                        .buttonStyle(.plain)
                        .padding(.vertical, -15)
                    }
                }
                .font(.caption)
                .foregroundStyle(status.isProblem ? ToolrollTheme.danger : ToolrollTheme.muted)
            }
        }
        .frame(maxWidth: .infinity, alignment: .trailing)
        .padding(.leading, 48)
        // With Remove beside it, VoiceOver reads the words, how the message is doing, and the button in turn.
        .accessibilityElement(children: onRemove == nil ? .ignore : .contain)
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
    let spacedParagraphs: Bool
    private let cache: ChatMarkdownCache
    private let cacheKey: ChatMarkdownCache.Key?
    private let initialBlocks: [ChatMarkdownCache.ParsedBlock]?
    private struct ParseTaskID: Equatable {
        let key: ChatMarkdownCache.Key?
        let text: String
        let streaming: Bool
    }

    @State private var inline: StreamingText?
    @State private var loaded: (key: ChatMarkdownCache.Key, text: String, blocks: [ChatMarkdownCache.ParsedBlock])?

    init(
        text: String,
        messageId: String = "",
        streaming: Bool = false,
        font: Font = .body,
        spacedParagraphs: Bool = false,
        cache: ChatMarkdownCache = .shared
    ) {
        self.text = text
        self.messageId = messageId
        self.streaming = streaming
        self.font = font
        self.spacedParagraphs = spacedParagraphs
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
                ReplyBlocks(blocks: blocks, font: font, spacedParagraphs: spacedParagraphs)
            } else {
                plainText
            }
        }
        // New words appear in place. A crossfade of the whole block ghosts the old lines while the text reflows, so a
        // streaming reply never animates its text; the Writing row's bars carry the motion (and honour Reduce Motion).
        .transaction { $0.animation = nil }
        .discardingLinks()
        .task(id: parseTaskID) {
            guard !text.isEmpty else { return }
            if streaming {
                guard inline?.source != text else { return }
                let result = await StreamingParser.shared.inline(text)
                if !Task.isCancelled { inline = result }
                return
            }
            guard let key = cacheKey else { return }
            if initialBlocks != nil || (loaded?.key == key && loaded?.text == text) { return }
            let state = Self.signposter.beginInterval("MarkdownParse")
            let parsed = await cache.parseAndCache(key: key, text: text)
            Self.signposter.endInterval("MarkdownParse", state)
            guard !Task.isCancelled else { return }
            loaded = (key, text, parsed)
        }
    }

    private var parseTaskID: ParseTaskID {
        ParseTaskID(key: streaming ? nil : cacheKey, text: text, streaming: streaming)
    }

    private var resolvedBlocks: [ChatMarkdownCache.ParsedBlock]? {
        guard let key = cacheKey else { return nil }
        if let loaded, loaded.key == key, loaded.text == text { return loaded.blocks }
        return initialBlocks
    }

    private var plainText: some View {
        Text(streaming ? inline?.display(text) ?? AttributedString(text) : AttributedString(text))
            .font(font)
            .foregroundStyle(ToolrollTheme.ink)
            .fixedSize(horizontal: false, vertical: true)
            .frame(maxWidth: .infinity, alignment: .leading)
    }
}

/// Parsed prose and code. `spacedParagraphs`: paragraphs stand 12 points apart instead of an empty line.
private struct ReplyBlocks: View {
    let blocks: [ChatMarkdownCache.ParsedBlock]
    var font: Font = .body
    var spacedParagraphs = false

    var body: some View {
        VStack(alignment: .leading, spacing: spacedParagraphs ? 12 : 10) {
            ForEach(Array(blocks.enumerated()), id: \.offset) { _, block in
                switch block {
                case .prose(let prose):
                    ForEach(Array((spacedParagraphs ? Self.paragraphs(prose) : [prose]).enumerated()), id: \.offset) { _, words in
                        Text(words)
                            .font(font)
                            .foregroundStyle(ToolrollTheme.ink)
                            .fixedSize(horizontal: false, vertical: true)
                            .frame(maxWidth: .infinity, alignment: .leading)
                    }
                case .code(let language, let code):
                    CodeBlock(language: language, code: code)
                }
            }
        }
    }

    private static func paragraphs(_ prose: AttributedString) -> [AttributedString] {
        var out: [AttributedString] = []
        var rest = prose[prose.startIndex...]
        while let gap = rest.range(of: "\n\n") {
            out.append(AttributedString(rest[..<gap.lowerBound]))
            rest = rest[gap.upperBound...]
        }
        out.append(AttributedString(rest))
        return out.filter { !$0.characters.allSatisfy(\.isWhitespace) }
    }
}

private struct CodeBlock: View {
    let language: String?
    let code: String
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize
    @State private var copied = 0

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            HStack(spacing: 6) {
                Image(systemName: "chevron.left.forwardslash.chevron.right")
                    .font(.caption2.weight(.semibold))
                    .foregroundStyle(ToolrollTheme.terminalMuted)
                    .accessibilityHidden(true)
                Text(language?.isEmpty == false ? language! : "Code")
                    .font(.caption.monospaced().weight(.medium))
                    .foregroundStyle(ToolrollTheme.terminalMuted)
                Spacer(minLength: 8)
                Button {
                    UIPasteboard.general.string = code
                    copied += 1
                } label: {
                    Label(copied > 0 ? "Copied" : "Copy", systemImage: copied > 0 ? "checkmark" : "doc.on.doc")
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(ToolrollTheme.terminalInk)
                        .padding(.horizontal, 10)
                        .padding(.vertical, 5)
                        .background(ToolrollTheme.terminalInk.opacity(0.08), in: Capsule())
                        .frame(minHeight: 32)
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityLabel("Copy code")
            }
            .padding(.horizontal, 12)
            .padding(.vertical, 6)
            .background(ToolrollTheme.terminalInk.opacity(0.05))
            Rectangle()
                .fill(ToolrollTheme.terminalInk.opacity(0.12))
                .frame(height: 0.5)
            Group {
                // At accessibility sizes code wraps instead of scrolling sideways.
                if dynamicTypeSize.isAccessibilitySize {
                    codeText.fixedSize(horizontal: false, vertical: true)
                } else {
                    ScrollView(.horizontal, showsIndicators: false) { codeText.fixedSize() }
                }
            }
            .padding(.horizontal, 12)
            .padding(.vertical, 11)
        }
        .terminalCard(radius: 12)
        .overlay(
            RoundedRectangle(cornerRadius: 12, style: .continuous)
                .strokeBorder(ToolrollTheme.border, lineWidth: 0.5)
        )
        .sensoryFeedback(.success, trigger: copied)
    }

    private var codeText: some View {
        Text(code)
            .font(.system(.footnote, design: .monospaced))
            .foregroundStyle(ToolrollTheme.terminalInk)
            .textSelection(.enabled)
    }
}

// MARK: - The work behind a lead answer

/// Which folded rows are open. Kept by the conversation and keyed by the Mac's ids, so a group opened while the answer
/// runs is still open once the answer is saved.
@MainActor @Observable
final class WorkFolds {
    private(set) var open: Set<String> = []
    /// The row that was just opened: it grows in place, so the conversation must not scroll to its end under the finger.
    private(set) var justOpened: String?
    @ObservationIgnored private var settle: Task<Void, Never>?

    func toggle(_ id: String) {
        guard open.remove(id) == nil else { return }
        open.insert(id)
        justOpened = id
        settle?.cancel()
        settle = Task { [weak self] in
            do { try await Task.sleep(for: .milliseconds(400)) } catch { return }
            self?.justOpened = nil
        }
    }
}

extension EnvironmentValues {
    @Entry var workFolds: WorkFolds?
}

private enum WorkRow {
    /// Between prose and a row.
    static let gap: CGFloat = 20
    /// A row as drawn; what opens is 44 points tall to the finger.
    static let height: CGFloat = 28
}

/// One quiet line that opens in place: its words, the time when it stands for a whole message, then a chevron. The words
/// give way, never the time.
private struct WorkFold<Detail: View>: View {
    let id: String
    let label: String
    var time: Date?
    @ViewBuilder let detail: () -> Detail
    @Environment(\.workFolds) private var folds
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.dynamicTypeSize) private var typeSize

    var body: some View {
        let open = folds?.open.contains(id) == true
        VStack(alignment: .leading, spacing: 4) {
            Button {
                withAnimation(reduceMotion ? nil : .easeInOut(duration: 0.2)) { folds?.toggle(id) }
            } label: {
                HStack(spacing: 8) {
                    let words = typeSize.isAccessibilitySize ? AnyLayout(VStackLayout(alignment: .leading, spacing: 2))
                        : AnyLayout(HStackLayout(spacing: 8))
                    words {
                        Text(label)
                            .lineLimit(typeSize.isAccessibilitySize ? nil : 1)
                            .truncationMode(.tail)
                            .multilineTextAlignment(.leading)
                        if let time { Text(time, style: .time).monospacedDigit().fixedSize() }
                    }
                    Image(systemName: "chevron.right")
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(ToolrollTheme.subtle)
                        .rotationEffect(.degrees(open ? 90 : 0))
                        .accessibilityHidden(true)
                }
                .font(.subheadline)
                .foregroundStyle(ToolrollTheme.muted)
                .frame(minHeight: 44)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .padding(.vertical, (WorkRow.height - 44) / 2)
            .accessibilityValue(open ? "Expanded" : "Collapsed")
            if open {
                detail()
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .padding(.top, 4)
                    .transition(.opacity)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }
}

/// Everything the lead said and did before its answer, in order. `messageId` nil: the answer is still running.
private struct WorkParts: View {
    let parts: [LeadWorkPart]
    var messageId: String?
    var showSources = false

    var body: some View {
        ForEach(parts, id: \.rowID) { part in
            switch part {
            case .say(let id, let text, _):
                // Words never animate, but they move with a row that opens above them, not ahead of it.
                Group {
                    if let messageId {
                        ReplyText(text: text, messageId: "\(messageId):\(id)", spacedParagraphs: true)
                        if showSources && text.contains("://") { ReplySources(text: text) }
                    } else {
                        LiveProse(text: text)
                    }
                }
                .geometryGroup()
            case .work(let id, let summary, let calls):
                WorkGroup(id: id, summary: summary, calls: calls)
            case .message(_, let message, let text):
                OperatorBubble(text: text, status: nil)
                    .contextMenu {
                        if !text.isEmpty {
                            Button { UIPasteboard.general.string = text } label: { Label("Copy", systemImage: "doc.on.doc") }
                            ShareLink(item: text) { Label("Share", systemImage: "square.and.arrow.up") }
                        }
                    }
                    .accessibilityIdentifier("chat.joined.\(message)")
                    .geometryGroup()
            case .other:
                EmptyView()
            }
        }
    }
}

/// A group of finished steps. One that failed stands under the line without opening anything.
private struct WorkGroup: View {
    let id: String
    let summary: String
    let calls: [LeadWorkCall]
    @Environment(\.dynamicTypeSize) private var typeSize

    var body: some View {
        let failed = calls.filter { $0.state == "failed" }
        let worked = calls.filter { $0.state != "failed" }
        VStack(alignment: .leading, spacing: 6) {
            if !summary.isEmpty {
                if ChatReplyWords.workGroupIsExpandable(summary: summary, calls: calls) {
                    WorkFold(id: "\(id):\(calls.first?.id ?? "0")", label: summary) {
                        VStack(alignment: .leading, spacing: 6) {
                            ForEach(worked, id: \.id) { step($0) }
                        }
                    }
                } else {
                    Text(summary)
                        .font(.subheadline)
                        .foregroundStyle(ToolrollTheme.muted)
                        .lineLimit(typeSize.isAccessibilitySize ? nil : 1)
                        .truncationMode(.tail)
                        .frame(minHeight: WorkRow.height)
                }
            }
            ForEach(failed, id: \.id) { call in
                HStack(alignment: .firstTextBaseline, spacing: 8) {
                    StatusGlyph(.failed, animate: false)
                        .alignmentGuide(.firstTextBaseline) { $0[VerticalAlignment.center] + 5 }
                        .accessibilityHidden(true)
                    Text("\(Text("\(call.label).").foregroundStyle(ToolrollTheme.ink)) \(call.reason ?? "")")
                        .font(.subheadline)
                        .foregroundStyle(ToolrollTheme.muted)
                        .lineLimit(nil)
                        .fixedSize(horizontal: false, vertical: true)
                }
                .accessibilityElement(children: .combine)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    private func step(_ call: LeadWorkCall) -> some View {
        Group {
            if let found = call.found, !found.isEmpty {
                if typeSize.isAccessibilitySize {
                    stackedStep(call.label, found: found)
                } else {
                    ViewThatFits(in: .horizontal) {
                        HStack(alignment: .firstTextBaseline, spacing: 12) {
                            Text(call.label)
                                .foregroundStyle(ToolrollTheme.ink)
                                .fixedSize(horizontal: true, vertical: false)
                            Spacer(minLength: 0)
                            Text(found)
                                .foregroundStyle(ToolrollTheme.muted)
                                .fixedSize(horizontal: true, vertical: false)
                        }
                        stackedStep(call.label, found: found)
                    }
                }
            } else {
                Text(call.label)
                    .foregroundStyle(ToolrollTheme.ink)
                    .lineLimit(nil)
                    .fixedSize(horizontal: false, vertical: true)
                    .frame(maxWidth: .infinity, alignment: .leading)
            }
        }
        .font(.footnote)
        .accessibilityElement(children: .combine)
    }

    private func stackedStep(_ label: String, found: String) -> some View {
        VStack(alignment: .leading, spacing: 2) {
            Text(label)
                .foregroundStyle(ToolrollTheme.ink)
                .lineLimit(nil)
                .fixedSize(horizontal: false, vertical: true)
                .frame(maxWidth: .infinity, alignment: .leading)
            Text(found)
                .foregroundStyle(ToolrollTheme.muted)
                .lineLimit(nil)
                .fixedSize(horizontal: false, vertical: true)
                .frame(maxWidth: .infinity, alignment: .leading)
        }
    }
}

// A burst can supersede queued parses. Only the current one needs to run.
private actor StreamingParser {
    static let shared = StreamingParser()

    func inline(_ source: String) -> StreamingText? {
        guard !Task.isCancelled else { return nil }
        return StreamingText(source: source, parsed: CompanionText.inlineMarkdown(source))
    }

    func blocks(_ source: String) -> [ChatMarkdownCache.ParsedBlock]? {
        guard !Task.isCancelled else { return nil }
        return ChatMarkdownCache.parseBlocks(source)
    }
}

struct StreamingText: Sendable {
    let source: String
    let parsed: AttributedString

    func display(_ next: String) -> AttributedString {
        guard next.utf8.starts(with: source.utf8) else { return AttributedString(next) }
        guard next.utf8.count != source.utf8.count else { return parsed }
        var result = parsed
        result.append(AttributedString(String(decoding: next.utf8.dropFirst(source.utf8.count), as: UTF8.self)))
        return result
    }
}

private struct LiveProse: View {
    let text: String
    @State private var loaded: (source: String, blocks: [ChatMarkdownCache.ParsedBlock])?

    // Keep finished paragraphs in place, but never display an older reply while waiting for formatting.
    private var visible: [ChatMarkdownCache.ParsedBlock] {
        guard let loaded, text.utf8.starts(with: loaded.source.utf8) else {
            return [.prose(AttributedString(text))]
        }
        guard text.utf8.count != loaded.source.utf8.count else { return loaded.blocks }
        var blocks = loaded.blocks
        let suffix = String(decoding: text.utf8.dropFirst(loaded.source.utf8.count), as: UTF8.self)
        if case .prose(var last)? = blocks.last {
            last.append(AttributedString(suffix))
            blocks[blocks.count - 1] = .prose(last)
        } else {
            blocks.append(.prose(AttributedString(suffix)))
        }
        return blocks
    }

    var body: some View {
        ReplyBlocks(blocks: visible, spacedParagraphs: true)
            .transaction { $0.animation = nil }
            .discardingLinks()
            .task(id: text) {
                guard let blocks = await StreamingParser.shared.blocks(text), !Task.isCancelled else { return }
                loaded = (text, blocks)
            }
    }
}

/// The live mark in a view tree of its own. It loops with `withAnimation`, which takes everything else that changes in the
/// same update along: in a conversation that just grew, the scroll position would rock back and forth with it.
private struct LiveMark: UIViewControllerRepresentable {
    let color: Color
    let height: CGFloat

    func makeUIViewController(context: Context) -> UIHostingController<LivePulseBars> {
        let host = UIHostingController(rootView: LivePulseBars(color: color, height: height))
        host.view.backgroundColor = .clear
        host.safeAreaRegions = []
        return host
    }

    func updateUIViewController(_ host: UIHostingController<LivePulseBars>, context: Context) {
        if host.rootView.color != color { host.rootView.color = color }
    }
}

/// The last row while it works: the live mark, what it is doing, and for how long.
private struct LiveRow: View {
    let label: String
    let since: Date
    @Environment(\.toolrollAppearance) private var appearance
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.dynamicTypeSize) private var typeSize
    @State private var shown: String
    @State private var changed = ContinuousClock.now

    init(label: String, since: Date) {
        self.label = label
        self.since = since
        _shown = State(initialValue: label)
    }

    var body: some View {
        HStack(spacing: 12) {
            LiveMark(color: appearance.tint, height: 16).frame(width: 20, height: 16)
            let words = typeSize.isAccessibilitySize ? AnyLayout(VStackLayout(alignment: .leading, spacing: 2))
                : AnyLayout(HStackLayout(alignment: .firstTextBaseline, spacing: 8))
            words {
                Text(shown)
                    .lineLimit(typeSize.isAccessibilitySize ? nil : 1)
                    .contentTransition(.opacity)
                TimelineView(.periodic(from: since, by: 1)) { tick in
                    Text(ChatWork.time(seconds: tick.date.timeIntervalSince(since))).monospacedDigit().fixedSize()
                }
            }
            .font(.subheadline)
            .foregroundStyle(ToolrollTheme.muted)
        }
        .frame(minHeight: WorkRow.height)
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(shown)
        .accessibilityIdentifier("lead.live")
        .task(id: label) {
            guard label != shown else { return }
            // Quick steps would flicker: the words change at most once a second, to the newest.
            do { try await Task.sleep(until: changed + .seconds(1), clock: .continuous) } catch { return }
            withAnimation(reduceMotion ? nil : .easeInOut(duration: 0.2)) { shown = label }
            changed = .now
            AccessibilityNotification.Announcement(label).post()
        }
    }
}

/// The lead's running answer: its sentences and finished rows so far, the words being written, then one live row. The row
/// is there from the moment the message is sent (`since`), before the Mac says anything.
struct LeadLiveReply: View {
    let snapshot: ChatTurnSnapshot?
    /// When it was asked from this phone; otherwise the row counts from when it came on screen.
    let since: Date?
    let leadName: String
    @State private var appeared = Date()

    var body: some View {
        let done = snapshot?.done == true
        VStack(alignment: .leading, spacing: WorkRow.gap) {
            WorkParts(parts: snapshot?.workParts ?? [])
            // Done: the row goes but its place stays until the saved answer's "Worked for" takes it, so nothing moves.
            LiveRow(label: snapshot == nil ? "Thinking" : snapshot?.work?.now ?? "Writing",
                    since: snapshot?.startedAt.map { Date(timeIntervalSince1970: $0 / 1000) } ?? since ?? appeared)
                .opacity(done ? 0 : 1)
                .accessibilityHidden(done)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .accessibilityElement(children: .contain)
        .accessibilityLabel("\(leadName) is replying")
    }
}

/// The running reply as an older Mac sends it: what the lead is doing now, the tools it used, and the text so far.
struct StreamingReply: View {
    @Environment(\.toolrollAppearance) private var appearance
    let snapshot: ChatTurnSnapshot
    let leadName: String

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            HStack(spacing: 8) {
                LiveMark(color: appearance.tint, height: 11).frame(width: 14, height: 11)
                TimelineView(.periodic(from: .now, by: 1)) { tick in
                    Text(ChatReplyWords.timedStatus(statusWords, started: snapshot.stepStartedAt, now: tick.date, minimumSeconds: 3))
                        .font(.subheadline)
                        .monospacedDigit()
                        .foregroundStyle(ToolrollTheme.muted)
                        .fixedSize(horizontal: false, vertical: true)
                }
            }
            .accessibilityElement(children: .ignore)
            .accessibilityLabel("\(leadName) is replying. \(statusWords)")
            let tools = snapshot.tools.filter { $0.state != "running" }
            if !tools.isEmpty {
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
            if !snapshot.text.isEmpty {
                ReplyText(text: snapshot.text, streaming: true)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    private var statusWords: String {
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

private struct ReplySources: View {
    let text: String
    private final class Entry {
        let values: [ChatSource]
        init(_ values: [ChatSource]) { self.values = values }
    }
    @MainActor private static let cache: NSCache<NSString, Entry> = {
        let cache = NSCache<NSString, Entry>()
        cache.countLimit = 128
        cache.totalCostLimit = 512 * 1024
        return cache
    }()
    @State private var loaded: (String, [ChatSource])?
    private var sources: [ChatSource] { loaded?.0 == text ? loaded?.1 ?? [] : [] }
    @State private var selected: ChatSource?

    var body: some View {
        ZStack(alignment: .leading) {
            if !sources.isEmpty {
                DisclosureGroup("Sources (\(sources.count))") {
                    ForEach(sources) { source in
                        Button { selected = source } label: {
                            HStack {
                                VStack(alignment: .leading) {
                                    Text(verbatim: source.host).font(.subheadline.bold())
                                    Text(verbatim: source.id).font(.caption)
                                        .foregroundStyle(ToolrollTheme.muted)
                                        .lineLimit(2).truncationMode(.middle)
                                }
                                Spacer()
                                Image(systemName: "safari")
                            }
                            .frame(minHeight: 44)
                            .contentShape(Rectangle())
                        }
                        .buttonStyle(.plain)
                        .accessibilityHint("Open in Safari")
                    }
                }
                .font(.subheadline)
                .frame(minHeight: 44)
            }
        }
        .task(id: text) {
            guard text.contains("://") else { return }
            if let hit = Self.cache.object(forKey: text as NSString) {
                loaded = (text, hit.values)
                return
            }
            let result = await Task.detached(priority: .utility) { [text] in ChatSource.sources(in: text) }.value
            guard !Task.isCancelled else { return }
            Self.cache.setObject(Entry(result), forKey: text as NSString, cost: text.utf8.count)
            loaded = (text, result)
        }
        .sheet(item: $selected) { source in SourceBrowser(url: source.url) }
    }
}

private struct SourceBrowser: UIViewControllerRepresentable {
    let url: URL
    func makeUIViewController(context: Context) -> SFSafariViewController { SFSafariViewController(url: url) }
    func updateUIViewController(_ controller: SFSafariViewController, context: Context) {}
}
