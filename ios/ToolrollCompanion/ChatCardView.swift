import SwiftUI
import ToolrollCompanionCore
import enum ToolrollShared.ChatReplyWords
import struct ToolrollShared.LeadSetup
import struct ToolrollShared.LeadTaskMention
import ToolrollSharedUI

struct ChatCardView: View {
    let card: PhoneChatCard
    var canAct = false
    var inFlight = false
    /// What happened when this phone tapped it (the Mac's words), until the Mac's copy says where it went.
    var outcome: LeadChatModel.CardOutcome? = nil
    /// Whether an approval here will show the passkey sheet (false while this iPhone's approvals are unlocked).
    var approvalAsksPasskey = true
    let onOpenTask: (String) -> Void
    let onDestination: (PhoneChatDestination?) -> Void
    let chatLink: URL?
    var taskLink: (String) -> URL? = { _ in nil }
    var onDirect: ((String) -> Void)?
    var onConfirm: (() -> Void)? = nil
    var onDismiss: (() -> Void)? = nil
    var onApprove: (() -> Void)? = nil
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.toolrollThemeColors) private var colors

    private var pending: Bool { card.state == "pending" }
    /// Nothing to confirm or approve here, but the card names a task, which opens on this phone.
    private var opensTaskOnly: Bool { card.task != nil && !card.canConfirm && !(card.approval != nil && onApprove != nil) }

    private var title: String { card.display?.title ?? card.label }
    private var terms: (shown: [String], more: [String]) { LeadSetup.terms(card.proposalDetails, title: title, setup: card.setup) }
    @State private var allTerms = false
    private var settled: Bool {
        !card.truncated && (outcomeIsDone || ["confirmed", "dismissed", "expired"].contains(card.state))
    }

    var body: some View {
        Group {
            if let view = card.card {
                LeadInformationView(card: view) { onDestination(card.target(for: $0)) }
                    .padding(view.activity == nil ? 14 : 18)
                    .card(radius: DesignTokens.Radius.card)
            } else if card.data {
                VStack(alignment: .leading, spacing: 10) {
                    Text(verbatim: title).font(.headline)
                    Text(verbatim: card.lines.isEmpty ? "This view can’t be shown." : card.lines.joined(separator: "\n"))
                        .font(.footnote)
                        .foregroundStyle(card.lines.isEmpty ? ToolrollTheme.muted : ToolrollTheme.ink)
                        .padding(12)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .background(colors.surfaceField, in: RoundedRectangle(cornerRadius: DesignTokens.Radius.small, style: .continuous))
                        .overlay(
                            RoundedRectangle(cornerRadius: DesignTokens.Radius.small, style: .continuous)
                                .strokeBorder(ToolrollTheme.border, lineWidth: 0.5)
                        )
                }
                .padding(14)
                .frame(maxWidth: .infinity, alignment: .leading)
                .card(radius: DesignTokens.Radius.card)
            } else if card.kind == "control", pending, !card.truncated, let destination = card.destination {
                Button { onDestination(destination) } label: {
                    HStack {
                        VStack(alignment: .leading, spacing: DesignTokens.spaceSm) {
                            Text(verbatim: destination.title ?? title).font(DesignTokens.typeHeadline)
                            if case .result = destination {
                                Text(verbatim: title).font(DesignTokens.typeFootnote).foregroundStyle(.secondary)
                            }
                        }
                        .multilineTextAlignment(.leading)
                        .fixedSize(horizontal: false, vertical: true)
                        Spacer(minLength: DesignTokens.spaceSm)
                        Image(systemName: "chevron.right").foregroundStyle(.secondary)
                    }
                    .padding(.horizontal, DesignTokens.phoneBlock)
                    .frame(minHeight: DesignTokens.targetTouch)
                    .contentShape(Rectangle())
                    .card()
                }
                .buttonStyle(.plain)
                .accessibilityIdentifier("chat.destination.\(card.id)")
            } else if let change = card.crew, let said = card.said {
                CrewChangeLine(said, change: change, open: onOpenTask)
            } else if settled {
                if let id = card.direct?.threadId, let onDirect {
                    Button { onDirect(id) } label: { receipt }.buttonStyle(.plain).accessibilityHint("Open chat")
                } else if let destination = card.destination {
                    Button { onDestination(destination) } label: { receipt }
                        .buttonStyle(.plain).accessibilityHint(destination.title ?? "Open task")
                } else if let task = card.task {
                    Button { onOpenTask(task) } label: { receipt }.buttonStyle(.plain).accessibilityHint("Open task")
                } else { receipt }
            } else {
                proposal
            }
        }
        .discardingLinks()
        .accessibilityElement(children: .contain)
        .animation(reduceMotion ? nil : .easeOut(duration: DesignTokens.motionFast), value: settled)
    }

    private var receipt: some View {
        let symbol = card.state == "expired" || card.direct?.queueState != nil ? "clock" : card.state == "dismissed" ? "xmark.circle" : "checkmark.circle"
        return HStack(spacing: 8) {
            if card.receiptTaskHeadline == nil { Image(systemName: symbol).accessibilityHidden(true) }
            VStack(alignment: .leading, spacing: 4) {
                Text(verbatim: receiptWords)
                if card.state == "confirmed", card.direct?.reply == true, let note = card.note { Text(verbatim: note) }
            }.fixedSize(horizontal: false, vertical: true)
            Spacer(minLength: 0)
            if card.receiptTaskHeadline == nil && (card.destination != nil || card.task != nil || (card.direct?.threadId != nil && onDirect != nil)) {
                Image(systemName: "chevron.right").accessibilityHidden(true)
            }
        }
        .font(.footnote)
        .foregroundStyle(ToolrollTheme.muted)
        .multilineTextAlignment(.leading)
        .frame(minHeight: 44)
        .contentShape(Rectangle())
    }

    private var receiptWords: String {
        if card.state == "expired", let note = card.note, note != "Expired — this conversation moved on." {
            return "\(note) \(title)"
        }
        if card.state == "expired" || card.state == "dismissed" {
            return "\(ChatReplyWords.cardState(card.state)) · \(title)"
        }
        if let state = card.direct?.queueState { return "\(state) · \(title)" }
        if let status = card.receiptTaskHeadline { return "\(title) · \(status)" }
        var result = card.said
        if card.state == "pending", case .done(let words) = outcome { result = words }
        if let said = result, !said.isEmpty {
            if card.kind == "task_action", said.hasPrefix("Stop requested for ") { return "Stop requested · \(title)" }
            if card.kind == "task", let id = card.task {
                if said.hasPrefix("Filed \(id).") { return "Filed · \(title)" }
                if said.hasPrefix("filed \(id) —") { return "Planning · \(title)" }
            }
            return said.contains(title) || title.hasSuffix("?") ? said : "\(said) \(title)"
        }
        return "\(stateWord?.text ?? "Confirmed") · \(title)"
    }

    private var proposal: some View {
        VStack(alignment: .leading, spacing: 8) {
            if pending && !card.truncated && stateWord?.tone == .needs { LeadNeedHeading() }
            if let context = card.display?.context {
                Text(verbatim: context).font(.footnote).foregroundStyle(ToolrollTheme.muted)
            }
            Text(verbatim: title)
                .font(.headline)
                .accessibilityAddTraits(.isHeader)
                .accessibilityIdentifier(stateWord?.tone == .needs ? "chat.card.waiting" : "chat.card.title")
            if card.truncated {
                if card.task != nil || card.destination != nil {
                    Text("This proposal is too long to show here.").font(DesignTokens.typeFootnote)
                } else {
                    Text("This proposal is too long to show here. Review it on your Mac.").font(.footnote)
                }
            } else {
                if let direct = card.direct {
                    if let prompt = card.lines.first { DirectPrompt(text: prompt) }
                    ForEach(Array(card.lines.dropFirst().enumerated()), id: \.offset) { _, detail in
                        Text(verbatim: detail).font(.footnote)
                    }
                    if direct.threadId == nil, card.state == "confirming", direct.stamp == nil {
                        Text("Working on it").font(.footnote)
                    }
                } else {
                    let visibleTerms = allTerms ? terms.shown + terms.more : terms.shown
                    if visibleTerms.count > 1 {
                        VStack(alignment: .leading, spacing: 0) {
                            ForEach(Array(visibleTerms.enumerated()), id: \.offset) { index, line in
                                Group {
                                    if card.display != nil { Text(verbatim: line) }
                                    else { markdownText(line) }
                                }
                                .font(index == 0 ? .subheadline.weight(.medium) : .footnote)
                                .foregroundStyle(index == 0 ? ToolrollTheme.ink : ToolrollTheme.muted)
                                .padding(.horizontal, 12)
                                .padding(.vertical, 8)
                                .frame(maxWidth: .infinity, alignment: .leading)
                                if index + 1 < visibleTerms.count {
                                    Rectangle()
                                        .fill(ToolrollTheme.border)
                                        .frame(height: 0.5)
                                        .padding(.leading, 12)
                                }
                            }
                        }
                        .background(colors.surfaceField, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
                        .overlay(
                            RoundedRectangle(cornerRadius: 12, style: .continuous)
                                .strokeBorder(ToolrollTheme.border, lineWidth: 0.5)
                        )
                    } else if let only = visibleTerms.first {
                        Group {
                            if card.display != nil { Text(verbatim: only) }
                            else { markdownText(only) }
                        }
                        .font(.subheadline)
                    }
                    if let said = card.said { Text(verbatim: said).font(.footnote) }
                    if !pending, let word = stateWord {
                        Text(word.text).font(.footnote).accessibilityIdentifier("chat.card.state")
                    }
                }
                if let note = card.note {
                    Text(verbatim: note).font(.footnote).foregroundStyle(ToolrollTheme.muted)
                } else if pending && !canAct && (card.canConfirm || card.approval != nil) {
                    Text("Cards wait until your Mac is back.").font(.footnote).foregroundStyle(ToolrollTheme.muted)
                }
            }
            if case .refused(let words)? = outcome, card.showsTapRefusal {
                Label { Text(verbatim: words) } icon: { Image(systemName: "exclamationmark.circle") }
                    .font(.footnote)
                    .foregroundStyle(ToolrollTheme.danger)
                    .accessibilityLabel("Didn't go through. \(words)")
            }
            if card.direct != nil || card.truncated || pending || card.task != nil {
                Rectangle()
                    .fill(ToolrollTheme.border)
                    .frame(height: 0.5)
                    .padding(.top, 2)
                CardActionRow { controls }.padding(.top, 2)
            }
        }
        .foregroundStyle(ToolrollTheme.ink)
        .fixedSize(horizontal: false, vertical: true)
        .padding(14)
        .frame(maxWidth: .infinity, alignment: .leading)
        .card(radius: 22)
    }

    private var outcomeIsDone: Bool { if case .done? = outcome { return true } else { return false } }

    @ViewBuilder private var controls: some View {
        if let direct = card.direct {
            if let id = direct.threadId, let onDirect {
                Button("Open chat") { onDirect(id) }
            } else if pending || card.state == "confirming" {
                if direct.stamp != nil, onDirect != nil, card.lines.first?.isEmpty == false, let onConfirm {
                    Button(card.state == "confirming" ? "Try again" : direct.reply ? "Send" : "Start chat", action: onConfirm)
                        .buttonStyle(ThemeButtonStyle(busy: inFlight))
                        .disabled(!canAct || inFlight)
                }
                if pending, let onDismiss {
                    CardMenu(label: "Chat options") {
                        Button("Dismiss", systemImage: "xmark", action: onDismiss)
                    }
                    .disabled(!canAct || inFlight)
                }
            }
        } else if card.truncated {
            navigation
        } else if pending {
            primary
            if let task = card.task, !opensTaskOnly {
                Button("Open task") { onOpenTask(task) }.buttonStyle(ThemeButtonStyle(.secondary))
            }
            if card.kind != "control", let onDismiss {
                CardMenu(label: "More: \(card.label)") {
                    if !terms.more.isEmpty {
                        Button(allTerms ? "Hide details" : "Show details", systemImage: "text.alignleft") { allTerms.toggle() }
                    }
                    if let url = card.task.flatMap(taskLink) { CopyLinkButton(url: url) }
                    Button("Dismiss", systemImage: "xmark", action: onDismiss).disabled(!canAct || inFlight)
                }
            }
        } else if let task = card.task {
            Button("Open task") { onOpenTask(task) }
        }
    }

    @ViewBuilder private var primary: some View {
        if let approval = card.approval, let onApprove {
            Button(action: onApprove) {
                if approvalAsksPasskey { Label(approval.label, systemImage: "person.badge.key") }
                else { Text(approval.label) }
            }
            .buttonStyle(ThemeButtonStyle(busy: inFlight))
            .disabled(!canAct || inFlight)
            .accessibilityLabel("\(approvalAsksPasskey ? "\(approval.label) with passkey" : approval.label): \(title)")
            .accessibilityHint("Shows what your Mac would \(approval.label.lowercased()) first.")
        } else if card.canConfirm, let onConfirm {
            let verb = card.actionLabel ?? "Confirm"
            let stop = card.display?.stop ?? ["Stop task", "Remove dependency", "Put away task"].contains(verb)
            Button(action: onConfirm) {
                if card.needsUnlock && approvalAsksPasskey { Label(verb, systemImage: "person.badge.key") }
                else { Text(verb) }
            }
            .buttonStyle(ThemeButtonStyle(stop ? .stop : .primary, busy: inFlight))
            .disabled(!canAct || inFlight)
            .accessibilityLabel("\(verb): \(title)")
            .accessibilityHint("Your Mac confirms it as your tap from this \(CompanionDeviceName.current).")
        } else {
            navigation
        }
    }

    @ViewBuilder private var navigation: some View {
        if let destination = card.destination {
            Button(destination.title ?? "Open task") { onDestination(destination) }
        } else if let task = card.task {
            Button("Open task") { onOpenTask(task) }.disabled(inFlight)
        } else if card.kind == "control", card.note == nil {
            Button("Open settings") { onDestination(.screen(name: .settings)) }
        } else if let chatLink {
            Button("Copy chat link") { UIPasteboard.general.url = chatLink }
        }
    }

    private var stateWord: (text: String, tone: WorkTone)? {
        if inFlight { return ("Working on it", .live) }
        if outcomeIsDone, card.state == "pending" { return (ChatReplyWords.cardState("confirmed"), .done) }
        if card.showsTapRefusal, case .refused? = outcome { return ("Didn't go through", .failed) }
        switch card.state {
        case "pending": return (ChatReplyWords.cardState("pending"), .needs)
        case "confirming" where card.direct?.stamp != nil: return nil
        case "confirming": return ("Working on it", .live)
        case "confirmed" where card.direct?.threadId != nil: return (card.direct?.reply == true ? "Sent" : "Started", .done)
        case "confirmed": return (ChatReplyWords.cardState("confirmed"), .done)
        case "refused": return (ChatReplyWords.cardState("refused"), .failed)
        case "dismissed": return (ChatReplyWords.cardState("dismissed"), .neutral)
        case "expired": return (ChatReplyWords.cardState("expired"), .neutral)
        default: return nil
        }
    }
}

/// The tasks the lead pointed at in one reply, as one list: tap a row to open it here.
/// When a single prominent card asks a question (`answer-decision`), its choices render
/// directly inside the card so you can answer without navigating to another screen.
struct ChatTaskList: View {
    let cards: [LeadTaskMention]
    let taskLink: (String) -> URL?
    let open: (LeadTaskMention, Bool) -> Void
    @Environment(\.newestLeadTasks) private var newest
    @Environment(CompanionAppState.self) private var appState

    private var inlineQuestionItem: (LeadTaskMention, Int?)? {
        guard cards.count == 1,
              let item = cards.first,
              !appState.demoDoneTasks.contains(item.task),
              item.needsAttention(in: newest),
              case .question(let decisionID) = item.destination,
              appState.supportsWorkV2 else { return nil }
        return (item, decisionID)
    }

    var body: some View {
        if let (item, decisionID) = inlineQuestionItem {
            InlineTaskQuestionCard(
                item: item,
                decisionID: decisionID,
                appState: appState,
                openTask: { open(item, true) }
            )
            .contextMenu {
                if let url = taskLink(item.task) { CopyLinkButton(url: url) }
            }
        } else {
            LeadTaskRows(cards, open: open) { item in
                if let url = taskLink(item.task) {
                    CardMenu(label: "More: \(item.title)") { CopyLinkButton(url: url) }
                }
            }
            .background {
                if cards.count > 1 || cards.first?.needsAttention(in: newest) == true {
                    Color.clear.card(radius: DesignTokens.radiusCard)
                }
            }
            .contextMenu {
                if cards.count == 1, let item = cards.first, let url = taskLink(item.task) {
                    CopyLinkButton(url: url)
                }
            }
        }
    }
}

/// Renders a task's decision question choices directly inside the chat card, with an optional
/// note and Confirm button, while keeping the header tappable to open the full task page.
private struct InlineTaskQuestionCard: View {
    let item: LeadTaskMention
    let decisionID: Int?
    let appState: CompanionAppState
    let openTask: () -> Void

    @Environment(\.toolrollThemeColors) private var colors
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize
    @State private var selectedID: String?
    @State private var note = ""
    @State private var sending = false
    @State private var answeredLabel: String?
    @State private var errorText: String?
    @State private var confirmIrreversible: StepQuestion.Option?

    private var question: StepQuestion? {
        guard let q = appState.steps(item.task).value?.question, !q.options.isEmpty else { return nil }
        if let targetID = decisionID, q.id != targetID { return nil }
        return q
    }

    var body: some View {
        Group {
            if let answeredLabel, question != nil {
                Button(action: openTask) {
                    HStack(spacing: 8) {
                        Image(systemName: "checkmark.circle.fill")
                            .foregroundStyle(DesignTokens.statusDone)
                            .accessibilityHidden(true)
                        VStack(alignment: .leading, spacing: 2) {
                            Text(verbatim: item.title)
                                .font(.subheadline.weight(.semibold))
                                .foregroundStyle(ToolrollTheme.ink)
                                .lineLimit(2)
                            Text(verbatim: "Answered: \(answeredLabel)")
                                .font(.footnote)
                                .foregroundStyle(ToolrollTheme.muted)
                        }
                        Spacer(minLength: 8)
                        Image(systemName: "chevron.right")
                            .font(.caption.weight(.semibold))
                            .foregroundStyle(ToolrollTheme.subtle)
                            .accessibilityHidden(true)
                    }
                    .padding(14)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .card(radius: DesignTokens.radiusCard)
                }
                .buttonStyle(.plain)
                .accessibilityIdentifier("lead.task.\(item.id)")
            } else if let question {
                let defaultID = question.options.first(where: \.recommended)?.id ?? question.options.first?.id
                let activeID = question.options.contains(where: { $0.id == selectedID }) ? selectedID : defaultID
                let activeOption = question.options.first(where: { $0.id == activeID })
                let disabled = sending || appState.isOffline || appState.actionInFlight || !appState.canRunActions

                VStack(alignment: .leading, spacing: 10) {
                    Button(action: openTask) {
                        HStack(alignment: .top, spacing: 8) {
                            VStack(alignment: .leading, spacing: 4) {
                                LeadNeedHeading()
                                Text(verbatim: item.title)
                                    .font(DesignTokens.typeHeadline)
                                    .foregroundStyle(DesignTokens.textPrimary)
                                    .multilineTextAlignment(.leading)
                                    .lineLimit(dynamicTypeSize.isAccessibilitySize ? nil : 3)
                                Text(verbatim: question.text)
                                    .font(DesignTokens.typeCallout)
                                    .foregroundStyle(DesignTokens.textSecondary)
                                    .multilineTextAlignment(.leading)
                                    .fixedSize(horizontal: false, vertical: true)
                            }
                            .frame(maxWidth: .infinity, alignment: .leading)
                            Image(systemName: "chevron.right")
                                .font(.caption.weight(.semibold))
                                .foregroundStyle(ToolrollTheme.subtle)
                                .padding(.top, 4)
                                .accessibilityHidden(true)
                        }
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel(item.spokenLabel)
                    .accessibilityHint("Opens the full task")
                    .accessibilityIdentifier("lead.task.\(item.id)")

                    // Inline radio options surface directly under the question
                    VStack(alignment: .leading, spacing: 0) {
                        ForEach(Array(question.options.indices), id: \.self) { index in
                            let option = question.options[index]
                            let isSelected = activeID == option.id
                            Button {
                                guard !disabled else { return }
                                selectedID = option.id
                            } label: {
                                HStack(alignment: .top, spacing: 10) {
                                    ZStack {
                                        if isSelected {
                                            Circle()
                                                .fill(DesignTokens.tintAction)
                                                .frame(width: 18, height: 18)
                                            Circle()
                                                .fill(DesignTokens.statusOnFill)
                                                .frame(width: 6, height: 6)
                                        } else {
                                            Circle()
                                                .strokeBorder(
                                                    option.recommended ? DesignTokens.tintAction : DesignTokens.textTertiary,
                                                    lineWidth: option.recommended ? 1.5 : 1.25
                                                )
                                                .frame(width: 18, height: 18)
                                        }
                                    }
                                    .padding(.top, 2)
                                    .accessibilityHidden(true)

                                    VStack(alignment: .leading, spacing: 2) {
                                        HStack(alignment: .firstTextBaseline, spacing: 6) {
                                            Text(verbatim: option.label)
                                                .font(.subheadline.weight(isSelected || option.recommended ? .semibold : .medium))
                                                .foregroundStyle(DesignTokens.textPrimary)
                                                .multilineTextAlignment(.leading)
                                                .fixedSize(horizontal: false, vertical: true)
                                            if option.recommended {
                                                Text("Recommended")
                                                    .font(.caption2.weight(.semibold))
                                                    .foregroundStyle(DesignTokens.tintAction)
                                                    .padding(.horizontal, 6)
                                                    .padding(.vertical, 2)
                                                    .background(DesignTokens.tintAction.opacity(0.14), in: Capsule())
                                            }
                                        }
                                        if !option.consequence.isEmpty {
                                            Text(verbatim: option.consequence)
                                                .font(DesignTokens.typeCaption)
                                                .foregroundStyle(DesignTokens.textSecondary)
                                                .multilineTextAlignment(.leading)
                                                .fixedSize(horizontal: false, vertical: true)
                                        }
                                        if !option.reversible {
                                            Text("Cannot be undone")
                                                .font(DesignTokens.typeCaption.weight(.medium))
                                                .foregroundStyle(DesignTokens.textFailed)
                                        }
                                    }
                                    .frame(maxWidth: .infinity, alignment: .leading)

                                    if !dynamicTypeSize.isAccessibilitySize {
                                        Text("\(index + 1)")
                                            .font(.system(.caption2, design: .monospaced).weight(.semibold))
                                            .foregroundStyle(isSelected ? DesignTokens.tintAction : DesignTokens.textSecondary)
                                            .padding(.horizontal, 6)
                                            .padding(.vertical, 3)
                                            .background(
                                                isSelected ? DesignTokens.tintAction.opacity(0.12) : colors.surfaceRaised,
                                                in: RoundedRectangle(cornerRadius: 6, style: .continuous)
                                            )
                                            .padding(.top, 1)
                                            .accessibilityHidden(true)
                                    }
                                }
                                .padding(.horizontal, 12)
                                .padding(.vertical, 10)
                                .frame(minHeight: 44, alignment: .leading)
                                .background(isSelected ? DesignTokens.tintAction.opacity(0.08) : .clear)
                                .contentShape(Rectangle())
                            }
                            .buttonStyle(.plain)
                            .disabled(disabled)
                            .accessibilityIdentifier("question.option.\(option.id)")
                            if index + 1 < question.options.count {
                                Rectangle()
                                    .fill(ToolrollTheme.border)
                                    .frame(height: 0.5)
                                    .padding(.leading, 40)
                            }
                        }
                    }
                    .background(colors.surfaceField, in: RoundedRectangle(cornerRadius: DesignTokens.Radius.small, style: .continuous))
                    .overlay(
                        RoundedRectangle(cornerRadius: DesignTokens.Radius.small, style: .continuous)
                            .strokeBorder(ToolrollTheme.border, lineWidth: 0.5)
                    )

                    if let errorText {
                        Text(verbatim: errorText)
                            .font(.caption)
                            .foregroundStyle(ToolrollTheme.danger)
                    }

                    HStack(spacing: 8) {
                        TextField(
                            "Add a note (optional)",
                            text: $note,
                            prompt: Text("Add a note (optional)").foregroundStyle(ToolrollTheme.muted),
                            axis: .vertical
                        )
                        .textFieldStyle(.plain)
                        .font(.footnote)
                        .lineLimit(1...3)
                        .padding(.horizontal, 10)
                        .padding(.vertical, 8)
                        .frame(minHeight: 38)
                        .background(colors.surfaceField, in: RoundedRectangle(cornerRadius: DesignTokens.Radius.small, style: .continuous))
                        .overlay(
                            RoundedRectangle(cornerRadius: DesignTokens.Radius.small, style: .continuous)
                                .strokeBorder(ToolrollTheme.border, lineWidth: 0.5)
                        )
                        .disabled(disabled)
                        .accessibilityIdentifier("question.note")

                        Button {
                            guard let option = activeOption else { return }
                            dismissKeyboard()
                            if option.reversible {
                                submit(question, option: option, confirm: false)
                            } else {
                                confirmIrreversible = option
                            }
                        } label: {
                            Group {
                                if sending {
                                    ProgressView().controlSize(.small).tint(DesignTokens.statusOnFill)
                                } else {
                                    Text(activeOption?.reversible == false ? "Review" : "Confirm")
                                        .font(.subheadline.weight(.semibold))
                                }
                            }
                            .foregroundStyle(DesignTokens.statusOnFill)
                            .padding(.horizontal, 14)
                            .frame(minHeight: 38)
                            .background(DesignTokens.tintAction, in: Capsule())
                            .frame(minHeight: 44)
                            .contentShape(Rectangle())
                        }
                        .buttonStyle(.plain)
                        .disabled(disabled || activeOption == nil)
                        .opacity(disabled || activeOption == nil ? 0.45 : 1)
                        .accessibilityIdentifier("question.submit")
                    }
                }
                .padding(14)
                .frame(maxWidth: .infinity, alignment: .leading)
                .card(radius: DesignTokens.radiusCard)
                .alert(
                    "This can’t be undone",
                    isPresented: Binding(get: { confirmIrreversible != nil }, set: { if !$0 { confirmIrreversible = nil } }),
                    presenting: confirmIrreversible
                ) { option in
                    Button("Confirm answer", role: .destructive) {
                        submit(question, option: option, confirm: true)
                    }
                    Button("Cancel", role: .cancel) {}
                } message: { option in
                    Text(verbatim: [option.label, option.consequence, note.trimmingCharacters(in: .whitespacesAndNewlines)].filter { !$0.isEmpty }.joined(separator: "\n"))
                }
            } else {
                LeadTaskRows([item], open: { _, _ in openTask() }) { _ in EmptyView() }
                    .background { Color.clear.card(radius: DesignTokens.radiusCard) }
            }
        }
        .task(id: item.task) {
            if appState.steps(item.task).value == nil && !appState.isOffline {
                await appState.loadSteps(item.task, quiet: true)
            }
        }
    }

    private func submit(_ question: StepQuestion, option: StepQuestion.Option, confirm: Bool) {
        guard !sending else { return }
        sending = true
        errorText = nil
        let cleanNote = note.trimmingCharacters(in: .whitespacesAndNewlines)
        Task {
            let ok = await appState.answerDecision(
                taskId: item.task,
                decisionId: question.id,
                choice: option.id,
                label: option.label,
                note: cleanNote.isEmpty ? nil : cleanNote,
                confirm: confirm
            )
            sending = false
            if ok {
                answeredLabel = option.label
                note = ""
                await appState.leadChat.refresh()
            } else {
                errorText = "Couldn’t save your answer. Try again."
            }
        }
    }
}

private struct CopyLinkButton: View {
    let url: URL
    var body: some View {
        Button("Copy link", systemImage: "link") { UIPasteboard.general.url = url }
    }
}

private extension PhoneChatDestination {
    var title: String? {
        switch self {
        case .screen(let name):
            switch name {
            case .settings: "Open settings"
            case .projects: "Open projects"
            case .appearance: "Open appearance"
            case .lead: "Name your lead"
            case .agents: "Agents and models"
            case .approvals: "Approvals and safety"
            case .workflows: "Open workflows"
            case .terminals: "Terminal access"
            }
        case .workflow: "Open workflow"
        case .flowCard: "Open run"
        case .result(_, let run): "Open result #\(run)"
        case .task: nil
        }
    }
}

/// An approval card's sheet: the Mac's own words and bound facts for exactly this card (never the lead's words alone),
/// then one act — with the passkey only when the Mac will ask for it.
struct CardApprovalSheet: View {
    let pending: LeadChatModel.PendingCardApproval
    let onConfirm: () -> Void
    let onCancel: () -> Void

    private var title: String { pending.card.approval.map { "\($0.label) from this card" } ?? "Confirm" }

    var body: some View {
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: 14) {
                    if let prepared = pending.prepared {
                        Text("Your Mac would do exactly this")
                            .font(.footnote.weight(.semibold))
                            .foregroundStyle(ToolrollTheme.muted)
                        Text(prepared.wording)
                            .font(.body.weight(.semibold))
                            .foregroundStyle(ToolrollTheme.ink)
                            .fixedSize(horizontal: false, vertical: true)
                        VStack(alignment: .leading, spacing: 4) {
                            ForEach(prepared.facts, id: \.self) { fact in
                                Text(fact).font(.footnote).foregroundStyle(ToolrollTheme.body)
                            }
                        }
                        if !pending.card.proposalDetails.isEmpty {
                            Divider()
                            Text("The lead's card")
                                .font(.footnote.weight(.semibold))
                                .foregroundStyle(ToolrollTheme.muted)
                            ForEach(Array(pending.card.proposalDetails.enumerated()), id: \.offset) { _, line in
                                Text(verbatim: line).font(.footnote).foregroundStyle(ToolrollTheme.body).fixedSize(horizontal: false, vertical: true)
                            }
                        }
                        Text(prepared.asksPasskey ? "Asks for your passkey, then your Mac checks it." : "Approvals are unlocked on this \(CompanionDeviceName.current), so this won't ask for your passkey.")
                            .font(.footnote)
                            .foregroundStyle(ToolrollTheme.muted)
                            .fixedSize(horizontal: false, vertical: true)
                    } else if pending.problem == nil {
                        HStack(spacing: 10) { ProgressView(); Text("Asking your Mac for the terms…").foregroundStyle(ToolrollTheme.body) }
                            .accessibilityElement(children: .combine)
                    }
                    if let problem = pending.problem {
                        Label { Text(problem) } icon: { Image(systemName: "exclamationmark.circle") }
                            .font(.callout)
                            .foregroundStyle(ToolrollTheme.danger)
                            .fixedSize(horizontal: false, vertical: true)
                    }
                }
                .padding(20)
                .frame(maxWidth: .infinity, alignment: .leading)
            }
            .background(ToolrollTheme.paper.ignoresSafeArea())
            .phoneTitle(title)
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("Cancel", action: onCancel).disabled(pending.working && pending.prepared != nil) }
            }
            .safeAreaInset(edge: .bottom) {
                if let prepared = pending.prepared, let act = pending.card.approval {
                    Button(action: onConfirm) {
                        if prepared.asksPasskey {
                            Label("\(act.label) with passkey", systemImage: "person.badge.key")
                        } else {
                            Text(act.label)
                        }
                    }
                    .buttonStyle(SignalButtonStyle(busy: pending.working))
                    .disabled(pending.working)
                    .padding(.horizontal, 20)
                    .padding(.vertical, 12)
                    .background(ToolrollTheme.paper)
                }
            }
        }
        .themedSheetBackground()
        .presentationDetents([.large])
    }
}

private struct DirectPrompt: View {
    let text: String
    @State private var expanded = false
    @State private var full: CGFloat = 0
    @State private var shown: CGFloat = 0

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            Text(verbatim: text)
                .lineLimit(expanded ? nil : 4)
                .fixedSize(horizontal: false, vertical: true)
                .frame(maxWidth: .infinity, alignment: .leading)
                .onGeometryChange(for: CGFloat.self) { $0.size.height } action: { shown = $0 }
                .background {
                    Text(verbatim: text).fixedSize(horizontal: false, vertical: true).hidden()
                        .onGeometryChange(for: CGFloat.self) { $0.size.height } action: { full = $0 }
                }
            if expanded || full > shown + 1 {
                Button(expanded ? "Show less" : "Read message") { expanded.toggle() }
                    .accessibilityIdentifier("direct.prompt.more")
                    .buttonStyle(PillButtonStyle())
            }
        }
        .font(.subheadline)
    }
}
