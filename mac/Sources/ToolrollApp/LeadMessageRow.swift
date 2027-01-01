import AppKit
import struct ToolrollCompanionCore.ChatSource
import SwiftUI
import ToolrollCore
import ToolrollSharedUI
import struct ToolrollShared.LeadTaskMention
import enum ToolrollShared.ChatReplyWords
import struct ToolrollShared.LeadSetup
import enum ToolrollShared.RelativeTime
import enum ToolrollShared.InlineOptionText

private struct LeadSources: View {
    let text: String
    @State private var loaded: (String, [ChatSource])?

    var body: some View {
        Group {
            if let (answer, sources) = loaded, answer == text, !sources.isEmpty {
                DisclosureGroup("Sources (\(sources.count))") {
                    ForEach(sources) { source in
                        Link(destination: source.url) {
                            Text(verbatim: source.host + source.url.path)
                                .lineLimit(1).truncationMode(.middle)
                        }
                        .help(source.url.absoluteString)
                        .frame(maxWidth: .infinity, alignment: .leading)
                    }
                }
            } else {
                Color.clear.frame(height: 0).accessibilityHidden(true)
            }
        }
        .task(id: text) {
            let sources = await Task.detached(priority: .utility) { [text] in ChatSource.sources(in: text) }.value
            if !Task.isCancelled { loaded = (text, sources) }
        }
    }
}

private struct LocalImageGallerySelection: Identifiable {
    let id = UUID()
    let images: [ParsedMessageAttachment]
    let initialIndex: Int
}

struct MessageAttachmentStrip: View {
    let attachments: [ParsedMessageAttachment]
    var inkColor: Color = ToolrollPalette.chatBubbleInk
    var onPreviewImage: (([ParsedMessageAttachment], Int) -> Void)? = nil

    private var images: [ParsedMessageAttachment] {
        attachments.filter { $0.kind == .image }
    }

    private var nonImages: [ParsedMessageAttachment] {
        attachments.filter { $0.kind != .image }
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            if !images.isEmpty {
                ScrollView(.horizontal, showsIndicators: false) {
                    HStack(spacing: 8) {
                        ForEach(Array(images.enumerated()), id: \.element.id) { idx, item in
                            Button {
                                onPreviewImage?(images, idx)
                            } label: {
                                LocalAttachmentThumbnail(item: item, inkColor: inkColor)
                            }
                            .buttonStyle(.plain)
                            .help(item.displayName)
                        }
                    }
                }
            }
            if !nonImages.isEmpty {
                HStack(spacing: 6) {
                    ForEach(nonImages) { item in
                        HStack(spacing: 5) {
                            Image(systemName: item.kind == .folder ? "folder.fill" : "doc.text.fill")
                                .font(.system(size: 10.5))
                            Text(item.displayName)
                                .font(.system(size: 11.5, weight: .medium))
                                .lineLimit(1)
                        }
                        .foregroundStyle(inkColor.opacity(0.9))
                        .padding(.horizontal, 8)
                        .padding(.vertical, 4)
                        .background(inkColor.opacity(0.10), in: RoundedRectangle(cornerRadius: 6, style: .continuous))
                    }
                }
            }
        }
    }
}

private struct LocalAttachmentThumbnail: View {
    let item: ParsedMessageAttachment
    let inkColor: Color
    @State private var nsImage: NSImage? = nil

    var body: some View {
        ZStack(alignment: .bottomLeading) {
            if let nsImage {
                Image(nsImage: nsImage)
                    .resizable()
                    .scaledToFill()
                    .frame(width: 148, height: 92)
                    .clipped()
            } else {
                VStack(spacing: 4) {
                    Image(systemName: "photo")
                        .font(.system(size: 18))
                        .foregroundStyle(inkColor.opacity(0.65))
                    Text(item.displayName)
                        .font(.system(size: 10.5))
                        .foregroundStyle(inkColor.opacity(0.75))
                        .lineLimit(1)
                        .padding(.horizontal, 6)
                }
                .frame(width: 148, height: 92)
                .background(inkColor.opacity(0.08))
            }

            if let px = item.pixelSize, !px.isEmpty, nsImage != nil {
                Text(px)
                    .font(.caption)
                    .padding(3)
                    .background(.regularMaterial, in: RoundedRectangle(cornerRadius: 3))
                    .padding(6)
            }
        }
        .clipShape(RoundedRectangle(cornerRadius: 8, style: .continuous))
        .onAppear {
            if nsImage == nil, FileManager.default.fileExists(atPath: item.path) {
                nsImage = NSImage(contentsOfFile: item.path)
            }
        }
    }
}

struct LocalAttachmentLightbox: View {
    let images: [ParsedMessageAttachment]
    @State private var currentIndex: Int
    @FocusState private var lightboxFocused: Bool
    @Environment(\.dismiss) private var dismiss

    init(images: [ParsedMessageAttachment], initialIndex: Int) {
        self.images = images
        let clamped = images.isEmpty ? 0 : min(max(0, initialIndex), images.count - 1)
        self._currentIndex = State(initialValue: clamped)
    }

    private var active: ParsedMessageAttachment? {
        guard currentIndex >= 0, currentIndex < images.count else { return nil }
        return images[currentIndex]
    }

    var body: some View {
        VStack(spacing: 0) {
            HStack(spacing: 10) {
                Text(active?.displayName ?? "Image")
                    .font(.system(size: 13, weight: .semibold))
                    .foregroundStyle(ToolrollPalette.ink)
                    .lineLimit(1)
                if let px = active?.pixelSize, !px.isEmpty {
                    Text(px)
                        .font(.system(size: 11, design: .monospaced))
                        .foregroundStyle(ToolrollPalette.muted)
                }
                if images.count > 1 {
                    Text("\(currentIndex + 1) / \(images.count)")
                        .font(.system(size: 11, design: .monospaced))
                        .foregroundStyle(ToolrollPalette.muted)
                }
                Spacer()
                if images.count > 1 {
                    Button { step(-1) } label: {
                        Image(systemName: "chevron.left")
                            .frame(width: 24, height: 22)
                    }
                    .buttonStyle(KitButtonStyle(.ghost, compact: true))
                    .disabled(currentIndex == 0)
                    .accessibilityLabel("Previous image")

                    Button { step(1) } label: {
                        Image(systemName: "chevron.right")
                            .frame(width: 24, height: 22)
                    }
                    .buttonStyle(KitButtonStyle(.ghost, compact: true))
                    .disabled(currentIndex >= images.count - 1)
                    .accessibilityLabel("Next image")
                }
                Button("Close") { dismiss() }
                    .buttonStyle(KitButtonStyle(.ghost, compact: true))
                    .keyboardShortcut(.cancelAction)
            }
            .padding(.horizontal, 16)
            .padding(.vertical, 10)
            .background(ToolrollPalette.paper)
            .overlay(alignment: .bottom) { HairlineDivider() }

            ZStack {
                ToolrollPalette.ground
                if let active, let nsImage = NSImage(contentsOfFile: active.path) {
                    Image(nsImage: nsImage)
                        .resizable()
                        .scaledToFit()
                        .padding(20)
                } else {
                    Text("Image file is no longer available on disk.")
                        .font(.system(size: 13))
                        .foregroundStyle(ToolrollPalette.muted)
                }
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity)
        }
        .frame(minWidth: 640, idealWidth: 820, minHeight: 460, idealHeight: 580)
        .background(ToolrollPalette.ground)
        .focusable()
        .focused($lightboxFocused)
        .focusEffectDisabled()
        .onAppear {
            lightboxFocused = true
        }
        .onKeyPress(.leftArrow) {
            step(-1)
            return .handled
        }
        .onKeyPress(.rightArrow) {
            step(1)
            return .handled
        }
    }

    private func step(_ delta: Int) {
        guard !images.isEmpty else { return }
        let next = currentIndex + delta
        if next >= 0 && next < images.count {
            currentIndex = next
        }
    }
}

struct LeadOperatorBubble: View {
    let text: String
    var attachments: [ParsedMessageAttachment] = []
    var wide: Bool = false
    var delivery: LeadDeliveryStatus? = nil
    var canTakeBack: Bool = false
    var takeBackSecondsLeft: Int = 0
    var isTakingBack: Bool = false
    var onTakeBack: (() -> Void)? = nil
    var onPreviewImage: (([ParsedMessageAttachment], Int) -> Void)? = nil
    var onRemove: (() -> Void)? = nil

    var body: some View {
        VStack(alignment: .trailing, spacing: 4) {
            HStack(alignment: .bottom, spacing: 8) {
                Spacer(minLength: wide ? 120 : 72)
                if canTakeBack, let onTakeBack {
                    Button {
                        onTakeBack()
                    } label: {
                        Text(isTakingBack ? "Taking back…" : "Take back")
                            .font(.system(size: 11, weight: .medium))
                            .foregroundStyle(ToolrollPalette.muted)
                            .padding(.horizontal, 6)
                            .padding(.vertical, 3)
                            .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .toolrollHoverSurface(cornerRadius: 6, isSelected: false)
                    .disabled(isTakingBack)
                    .help("Take back this message (\(takeBackSecondsLeft)s left)")
                    .accessibilityLabel("Take back message, \(takeBackSecondsLeft) seconds left")
                }
                VStack(alignment: .trailing, spacing: 8) {
                    if !text.isEmpty {
                        Text(text)
                            .font(.system(size: wide ? 13.5 : 13))
                            .lineSpacing(wide ? 3 : 2.5)
                            .foregroundStyle(ToolrollPalette.chatBubbleInk)
                            .textSelection(.enabled)
                            .fixedSize(horizontal: false, vertical: true)
                    }
                    if !attachments.isEmpty {
                        MessageAttachmentStrip(
                            attachments: attachments,
                            inkColor: ToolrollPalette.chatBubbleInk,
                            onPreviewImage: onPreviewImage
                        )
                    }
                }
                .padding(.horizontal, wide ? 14 : 12)
                .padding(.vertical, wide ? 9 : 8)
                .background(ToolrollPalette.chatBubble, in: RoundedRectangle(cornerRadius: 18, style: .continuous))
            }
            if let delivery {
                HStack(spacing: 4) {
                    if delivery.isProblem {
                        Image(systemName: "exclamationmark.circle").accessibilityHidden(true)
                    }
                    Text(delivery.shown)
                        .multilineTextAlignment(.trailing)
                        .fixedSize(horizontal: false, vertical: true)
                    if let onRemove {
                        Button("Remove", action: onRemove)
                            .buttonStyle(.plain)
                            .fontWeight(.medium)
                            .padding(.leading, 4)
                            .help("Remove this message before the Lead reads it")
                    }
                }
                .font(.system(size: 11.5))
                .foregroundStyle(delivery.isProblem ? ToolrollPalette.danger : ToolrollPalette.muted)
            }
        }
        .frame(maxWidth: .infinity, alignment: .trailing)
        .accessibilityElement(children: .combine)
        .accessibilityLabel(text.isEmpty ? "You sent attachments" : "You: \(text)")
        .accessibilityValue(delivery?.spoken ?? "")
    }
}

extension LeadChatCard {
    var taskMention: LeadTaskMention? {
        guard !data, let headline = taskHeadline, state == "confirmed" || (kind == "control" && state == "pending"),
              let link = links.first(where: { $0.task != nil }), let task = link.task, !task.isEmpty else { return nil }
        let title = taskCurrent == nil && taskNeed == nil && ["task", "task_action"].contains(kind) ? lines.first ?? label : label
        return LeadTaskMention(id: id, task: taskCurrent ?? task, title: title, headline: headline, need: taskNeed, href: link.href, tab: link.tab)
    }
}

struct LeadMessageRow: View {
    let message: LeadMessage
    let memory: LeadThreadMemory
    var answer: String = ""
    var account: String = ""
    var leadName: String = "Lead"
    var senderInk: Color? = nil
    var wide: Bool = false
    var delivery: LeadDeliveryStatus? = nil
    var canTakeBack: Bool = false
    var takeBackSecondsLeft: Int = 0
    var isTakingBack: Bool = false
    var onTakeBack: (() -> Void)? = nil
    var onSelectAskOption: ((String) -> Void)? = nil
    var workflowLabel: ((LeadChatCard) -> AnyView)? = nil
    var onConfirmProposal: ((LeadChatCard) -> Void)? = nil
    var onDismissProposal: ((LeadChatCard) -> Void)? = nil
    var onOpenLink: ((LeadChatLink) -> Void)? = nil
    var onOpenTask: ((LeadTaskMention, Bool) -> Void)? = nil
    var askedAt: String? = nil
    @Environment(\.newestLeadTasks) private var newest

    @State private var previewGallery: LocalImageGallerySelection? = nil
    @State private var detailsOpen = false
    @State private var openedTerms: Set<Int> = []

    private static let clock: DateFormatter = {
        let formatter = DateFormatter()
        formatter.timeStyle = .short
        formatter.dateStyle = .none
        return formatter
    }()

    private var sentAt: Date? { RelativeTime.date(message.at) }

    var body: some View {
        if let fold = message.work?.fold, message.cards.isEmpty {
            foldedUpdate(fold)
        } else if message.earlierUpdate == true, !memory.seen.contains(message.id) {
            DisclosureGroup("Earlier updates", isExpanded: memory.isOpen("earlier/\(message.id)")) { content }
                .font(.callout)
        } else {
            content.onAppear {
                if message.automatic == true { memory.seen.insert(message.id) }
            }
        }
    }

    private func foldedUpdate(_ fold: String) -> some View {
        let isOpen = memory.isOpen("\(message.id)/fold")
        return VStack(alignment: .leading, spacing: 4) {
            LeadFoldRow(label: fold, time: sentAt.map(Self.clock.string(from:)), isOpen: isOpen)
            if isOpen.wrappedValue {
                LeadProse(text: message.text, size: wide ? 13.5 : 13).transition(.opacity)
                cardsAndQuestion
            }
        }
        .padding(.horizontal, 2)
    }

    @ViewBuilder private var cardsAndQuestion: some View {
        if message.text.localizedCaseInsensitiveContains("https://") { LeadSources(text: message.text) }
        let told = message.cards.compactMap { card in card.sent.map { LeadSentCard(id: card.id, sent: $0, stopped: card.crew?.stopped == true) } }
        if !told.isEmpty {
            LeadSentList(told, open: onOpenLink.map { open in
                { task in if let link = message.cards.first(where: { $0.sent?.task == task })?.links.first { open(link) } }
            })
            .buttonStyle(KitButtonStyle(compact: true))
        }
        ForEach(message.cards.filter { $0.taskMention == nil && $0.sent == nil }) { card in
            if let view = card.card {
                LeadInformationView(card: view) { button in
                    let link = card.links.first { $0.href == button.path }
                    onOpenLink?(link ?? LeadChatLink(label: button.label, href: button.path))
                }
                .padding(view.activity == nil ? 12 : 18)
                .background(ToolrollPalette.raised, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
            } else if card.workflow == true, card.state == "pending", let workflowLabel {
                workflowLabel(card)
            } else if let change = card.crew, let said = card.said {
                CrewChangeLine(said, change: change, open: onOpenLink.map { open in { _ in if let link = card.links.first { open(link) } } })
            } else {
                leadCardView(card)
            }
        }
        let mentions = message.cards.filter { $0.sent == nil }.compactMap(\.taskMention)
        if !mentions.isEmpty {
            LeadTaskRows(mentions, open: { item, prominent in
                if let onOpenTask {
                    onOpenTask(item, prominent)
                } else if let link = message.cards.first(where: { $0.id == item.id })?.links.first(where: { $0.task == item.task }) {
                    onOpenLink?(link)
                }
            }) { _ in EmptyView() }
            .background {
                if mentions.count > 1 || mentions.first?.needsAttention(in: newest) == true {
                    RoundedRectangle(cornerRadius: DesignTokens.radiusCard, style: .continuous).fill(ToolrollPalette.raised)
                }
            }
        }

        if let ask = message.ask {
            leadAskView(ask)
        }
    }

    private var sender: some View {
        HStack(spacing: 6) {
            Text(message.updateTitle ?? (message.automatic == true ? "Automatic update" : leadName))
                .font(.system(size: wide ? 12 : 11.5, weight: .semibold))
                .tracking(-0.1)
                .foregroundStyle(senderInk ?? ToolrollPalette.ink)
            if let sentAt {
                Text(Self.clock.string(from: sentAt))
                    .font(.system(size: 11))
                    .foregroundStyle(ToolrollPalette.muted)
                    .accessibilityLabel("Sent \(Self.clock.string(from: sentAt))")
            }
        }
    }

    @ViewBuilder private var content: some View {
        if message.isOperator {
            let parsed = ComposerAttachmentStore.parseAttachedContext(from: message.text)
            VStack(alignment: .trailing, spacing: 4) {
                if let receipt = message.crew?.receipt ?? message.setup?.receipt {
                    Text(receipt).font(.footnote).foregroundStyle(ToolrollPalette.muted)
                }
                LeadOperatorBubble(
                    text: parsed.body,
                    attachments: parsed.attachments,
                    wide: wide,
                    delivery: delivery,
                    canTakeBack: canTakeBack,
                    takeBackSecondsLeft: takeBackSecondsLeft,
                    isTakingBack: isTakingBack,
                    onTakeBack: onTakeBack
                ) { imgs, idx in
                    previewGallery = LocalImageGallerySelection(images: imgs, initialIndex: idx)
                }
                .sheet(item: $previewGallery) { gallery in
                    LocalAttachmentLightbox(images: gallery.images, initialIndex: gallery.initialIndex)
                        .dismissSheetOnOutsideClick()
                }
            }
        } else if let work = message.work {
            VStack(alignment: .leading, spacing: 8) {
                if message.automatic == true {
                    HStack(spacing: wide ? 10 : 9) {
                        ProviderBrandGlyph(provider: "lead", size: wide ? 22 : 20)
                        sender
                    }
                }
                LeadSavedAnswer(text: message.text, work: work, answer: answer, memory: memory, wide: wide) { cardsAndQuestion }
            }
            .padding(.horizontal, 2)
            .help(sentAt.map { "Sent \(Self.clock.string(from: $0))" } ?? "")
        } else {
            HStack(alignment: .top, spacing: wide ? 10 : 9) {
                ProviderBrandGlyph(provider: "lead", size: wide ? 22 : 20)
                    .padding(.top, 1)

                VStack(alignment: .leading, spacing: wide ? 8 : 6) {
                    sender
                    if let counts = ChatReplyWords.counts(message.activity) {
                        HStack(alignment: .firstTextBaseline, spacing: 8) {
                            Text(ChatReplyWords.workedLine(replyAt: sentAt, askedAt: message.automatic == true ? nil : RelativeTime.date(askedAt)))
                                .font(.system(size: 11.5))
                                .foregroundStyle(ToolrollPalette.muted)
                            DisclosureGroup(isExpanded: $detailsOpen) {
                                Text(counts)
                                    .font(.system(size: 11.5))
                                    .foregroundStyle(ToolrollPalette.muted)
                                    .padding(.top, 2)
                            } label: {
                                Text("Details")
                                    .font(.system(size: 11.5))
                                    .foregroundStyle(ToolrollPalette.muted)
                            }
                            .disclosureGroupStyle(.automatic)
                            .accessibilityLabel("Details: \(counts)")
                        }
                    }

                    let split = ChatReplyWords.splitStoppedNotice(message.text)
                    if !split.body.isEmpty {
                        NativeMarkdownView(markdown: split.body, compact: true, bodyFontSize: wide ? 13.5 : 13)
                            .frame(maxWidth: .infinity, alignment: .leading)
                    }

                    cardsAndQuestion

                    if let stopped = split.stoppedNotice {
                        Text(stopped)
                            .font(.system(size: 12))
                            .foregroundStyle(ToolrollPalette.muted)
                            .fixedSize(horizontal: false, vertical: true)
                    }
                }
                .frame(maxWidth: .infinity, alignment: .leading)
            }
            .padding(.horizontal, 2)
        }
    }

    private func leadCardView(_ card: LeadChatCard) -> some View {
        let isPending = card.state == "pending"
        let isConfirmed = card.state == "confirmed"
        let isRefused = card.state == "refused"
        let isConfirmPrimary = card.primary?.kind == "confirm"
        let isApprovalPending = isPending && isConfirmPrimary
        let showPrimary = isPending && card.primary != nil
        let details = card.lines.dropFirst(isApprovalPending && card.lines.first == card.label ? 1 : 0)
        let filteredLinks: [LeadChatLink] = card.links.filter { link in
            guard showPrimary, let primary = card.primary else { return true }
            if let primaryHref = primary.href, !primaryHref.isEmpty, link.href == primaryHref {
                return false
            }
            if link.label.caseInsensitiveCompare(primary.label) == .orderedSame {
                return false
            }
            return true
        }

        let terms = LeadSetup.terms(Array(details), title: card.label, setup: card.setup)
        let opened = openedTerms.contains(card.id)

        return VStack(alignment: .leading, spacing: 8) {
            if isApprovalPending { LeadNeedHeading() }
            HStack(spacing: 7) {
                if !card.data && !isApprovalPending && !(card.taskHeadline != nil && (card.kind == "control" || isConfirmed)) {
                    StatusGlyph(tone: cardTone(state: card.state))
                }
                Text(card.label.isEmpty ? card.kind.capitalized : card.label)
                    .font(.system(size: 12, weight: .semibold))
                    .foregroundStyle(ToolrollPalette.ink)
                Spacer(minLength: 6)
                if let headline = card.taskHeadline, card.kind == "control" || isConfirmed {
                    Text(verbatim: headline).font(.callout).foregroundStyle(.secondary).fixedSize()
                } else if !card.data && !isPending {
                    Text(cardStateLabel(card.state))
                        .font(.system(size: 10.5, weight: .medium))
                        .foregroundStyle(isConfirmed ? ToolrollPalette.success : (isRefused ? ToolrollPalette.danger : ToolrollPalette.muted))
                }
            }

            if !details.isEmpty {
                VStack(alignment: .leading, spacing: 4) {
                    ForEach(Array((opened ? terms.shown + terms.more : terms.shown).enumerated()), id: \.offset) { idx, line in
                        Text(line)
                            .font(.system(size: idx == 0 ? 13 : 12, weight: idx == 0 ? .medium : .regular))
                            .foregroundStyle(idx == 0 ? ToolrollPalette.ink : ToolrollPalette.muted)
                            .textSelection(.enabled)
                            .fixedSize(horizontal: false, vertical: true)
                    }
                }
            }

            if let said = card.said, !said.isEmpty {
                Text(said)
                    .font(.system(size: 12))
                    .foregroundStyle(isRefused ? ToolrollPalette.danger : ToolrollPalette.muted)
                    .fixedSize(horizontal: false, vertical: true)
            } else if let note = card.note, !note.isEmpty {
                Text(note)
                    .font(.system(size: 11.5))
                    .foregroundStyle(ToolrollPalette.muted)
                    .fixedSize(horizontal: false, vertical: true)
            }

            if showPrimary || card.dismissable || !filteredLinks.isEmpty {
                HStack(spacing: 8) {
                    if let primary = card.primary, isPending {
                        if primary.kind == "confirm" {
                            Button {
                                onConfirmProposal?(card)
                            } label: {
                                Text(primary.label)
                                    .font(.system(size: 11.5, weight: .semibold))
                                    .padding(.horizontal, 11)
                                    .frame(height: 26)
                                    .contentShape(Capsule())
                            }
                            .buttonStyle(KitButtonStyle(.primary, compact: true))
                        } else if let href = primary.href {
                            linkButton(primary.label) {
                                onOpenLink?(LeadChatLink(label: primary.label, href: href, task: primary.task, tab: primary.tab))
                            }
                        }
                    }

                    if card.dismissable && isPending {
                        Button {
                            onDismissProposal?(card)
                        } label: {
                            Text("Dismiss")
                                .font(.system(size: 11.5, weight: .medium))
                                .foregroundStyle(ToolrollPalette.muted)
                                .padding(.horizontal, 9)
                                .frame(height: 26)
                                .contentShape(Capsule())
                        }
                        .buttonStyle(.plain)
                        .toolrollHoverSurface(cornerRadius: 6, isSelected: false)
                    }

                    if !terms.more.isEmpty {
                        Button {
                            if opened { openedTerms.remove(card.id) } else { openedTerms.insert(card.id) }
                        } label: {
                            Text(opened ? "Hide details" : "Show details")
                                .font(.system(size: 11.5, weight: .medium))
                                .foregroundStyle(ToolrollPalette.muted)
                                .padding(.horizontal, 9)
                                .frame(height: 26)
                                .contentShape(Capsule())
                        }
                        .buttonStyle(.plain)
                        .toolrollHoverSurface(cornerRadius: 6, isSelected: false)
                    }

                    ForEach(filteredLinks) { link in
                        linkButton(link.label) { onOpenLink?(link) }
                    }

                    Spacer(minLength: 0)
                }
                .padding(.top, 2)
            }
        }
        .padding(12)
        .background(ToolrollPalette.raised, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: 12, style: .continuous)
                .strokeBorder(ToolrollPalette.line, lineWidth: 1)
        )
    }

    private func leadAskView(_ ask: LeadChatAsk) -> some View {
        VStack(alignment: .leading, spacing: 10) {
            if !ask.question.isEmpty {
                HStack(alignment: .top, spacing: 8) {
                    if ask.open {
                        Image(systemName: "questionmark.circle.fill")
                            .font(.system(size: 13, weight: .semibold))
                            .foregroundStyle(ToolrollPalette.tint)
                            .padding(.top, 1)
                            .accessibilityHidden(true)
                    }
                    Text(ask.question)
                        .font(.system(size: 13, weight: .semibold))
                        .foregroundStyle(ToolrollPalette.ink)
                        .fixedSize(horizontal: false, vertical: true)
                }
            }

            if !ask.options.isEmpty {
                VStack(alignment: .leading, spacing: 6) {
                    ForEach(Array(ask.options.enumerated()), id: \.offset) { index, raw in
                        let parsed = InlineOptionText.parse(raw)
                        LeadAskOptionButton(
                            index: index + 1,
                            label: parsed.label,
                            recommended: parsed.recommended,
                            open: ask.open
                        ) {
                            onSelectAskOption?(raw)
                        }
                    }
                }
            }
        }
        .padding(14)
        .background(ToolrollPalette.raised, in: RoundedRectangle(cornerRadius: 14, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: 14, style: .continuous)
                .strokeBorder(ToolrollPalette.line, lineWidth: 1)
        )
    }

    private func linkButton(_ label: String, act: @escaping () -> Void) -> some View {
        Button(action: act) {
            HStack(spacing: 4) {
                Text(label)
                Image(systemName: "arrow.up.right")
                    .font(.system(size: 9, weight: .semibold))
            }
            .font(.system(size: 11.5, weight: .medium))
            .foregroundStyle(ToolrollPalette.ink)
            .padding(.horizontal, 6)
            .frame(height: 26)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .toolrollHoverSurface(cornerRadius: 6, isSelected: false)
    }

    private func cardTone(state: String) -> TaskStatusTone {
        switch state {
        case "confirmed": .finished
        case "refused": .failed
        default: .unknown
        }
    }

    private func cardStateLabel(_ state: String) -> String {
        ChatReplyWords.cardState(state)
    }
}

private struct LeadAskOptionButton: View {
    let index: Int
    let label: String
    let recommended: Bool
    let open: Bool
    let action: () -> Void
    @State private var hovered = false

    private var badgeFill: Color {
        if recommended { return DesignTokens.statusDone.opacity(0.16) }
        if hovered && open { return ToolrollPalette.tint.opacity(0.16) }
        return Color.primary.opacity(0.08)
    }

    private var badgeInk: Color {
        if recommended { return DesignTokens.textDone }
        if hovered && open { return ToolrollPalette.tint }
        return open ? ToolrollPalette.ink : ToolrollPalette.muted
    }

    private var borderColor: Color {
        if hovered && open { return ToolrollPalette.tint.opacity(0.5) }
        if recommended && open { return DesignTokens.statusDone.opacity(0.38) }
        return ToolrollPalette.line
    }

    var body: some View {
        Button(action: action) {
            HStack(spacing: 10) {
                Text("\(index)")
                    .font(.system(size: 11, weight: .bold, design: .monospaced))
                    .foregroundStyle(badgeInk)
                    .frame(width: 22, height: 22)
                    .background(badgeFill, in: RoundedRectangle(cornerRadius: 6, style: .continuous))
                    .accessibilityHidden(true)

                Text(label)
                    .font(.system(size: 12.5, weight: recommended ? .semibold : .medium))
                    .foregroundStyle(open ? ToolrollPalette.ink : ToolrollPalette.muted)
                    .multilineTextAlignment(.leading)
                    .fixedSize(horizontal: false, vertical: true)

                if recommended {
                    Text("Recommended")
                        .font(.system(size: 10, weight: .semibold))
                        .foregroundStyle(DesignTokens.textDone)
                        .padding(.horizontal, 6)
                        .padding(.vertical, 2)
                        .background(DesignTokens.statusDone.opacity(0.14), in: Capsule())
                        .fixedSize()
                }

                Spacer(minLength: 6)

                if open {
                    Image(systemName: "arrow.up.right")
                        .font(.system(size: 10, weight: .semibold))
                        .foregroundStyle(hovered ? ToolrollPalette.tint : ToolrollPalette.muted)
                        .accessibilityHidden(true)
                }
            }
            .padding(.horizontal, 10)
            .padding(.vertical, 8)
            .frame(maxWidth: .infinity, minHeight: 38, alignment: .leading)
            .background(
                hovered && open ? ToolrollPalette.tint.opacity(0.08) : ToolrollPalette.field,
                in: RoundedRectangle(cornerRadius: 10, style: .continuous)
            )
            .overlay(
                RoundedRectangle(cornerRadius: 10, style: .continuous)
                    .strokeBorder(borderColor, lineWidth: hovered && open ? 1.25 : 1)
            )
            .contentShape(RoundedRectangle(cornerRadius: 10, style: .continuous))
        }
        .buttonStyle(.plain)
        .disabled(!open)
        .onHover { hovered = $0 }
        .accessibilityLabel(Text(verbatim: "\(label)\(recommended ? ", Recommended" : "")"))
    }
}
