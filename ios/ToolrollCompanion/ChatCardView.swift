import SwiftUI
import ToolrollCompanionCore
import enum ToolrollShared.ChatReplyWords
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

    private var pending: Bool { card.state == "pending" }
    /// Nothing to confirm or approve here, but the card names a task, which opens on this phone.
    private var opensTaskOnly: Bool { card.task != nil && !card.canConfirm && !(card.approval != nil && onApprove != nil) }

    private var title: String { card.display?.title ?? card.label }
    private var settled: Bool {
        !card.truncated && (outcomeIsDone || ["confirmed", "dismissed", "expired"].contains(card.state))
    }

    var body: some View {
        Group {
            if let view = card.card {
                LeadInformationView(card: view) { onDestination(card.target(for: $0)) }
                    .padding(view.activity == nil ? 14 : 18)
                    .card(radius: 22)
            } else if card.data {
                VStack(alignment: .leading, spacing: 8) {
                    Text(verbatim: title).font(.headline)
                    Text(verbatim: card.lines.isEmpty ? "This view can’t be shown." : card.lines.joined(separator: "\n"))
                }
                .padding(14)
                .frame(maxWidth: .infinity, alignment: .leading)
                .card(radius: 22)
            } else if card.kind == "control", pending, !card.truncated, let destination = card.destination {
                Button { onDestination(destination) } label: {
                    HStack {
                        VStack(alignment: .leading, spacing: DesignTokens.spaceSm) {
                            Text(verbatim: destination.title ?? title).font(DesignTokens.typeHeadline)
                            if case .result = destination {
                                Text(verbatim: title).font(DesignTokens.typeFootnote).foregroundStyle(.secondary)
                            } else if destination == .screen(name: .lead) {
                                Text("Change the lead’s name on your Mac.").font(DesignTokens.typeFootnote).foregroundStyle(.secondary)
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
            return said.contains(title) ? said : "\(said) \(title)"
        }
        return "\(stateWord?.text ?? "Confirmed") · \(title)"
    }

    private var proposal: some View {
        VStack(alignment: .leading, spacing: 8) {
            if let context = card.display?.context {
                Text(verbatim: context).font(.footnote).foregroundStyle(ToolrollTheme.muted)
            }
            Text(verbatim: title)
                .font(.headline)
                .accessibilityAddTraits(.isHeader)
                .accessibilityIdentifier(stateWord?.tone == .needs ? "chat.card.waiting" : "chat.card.title")
            if card.truncated {
                Text(card.task != nil || card.destination != nil
                     ? "This proposal is too long to show here."
                     : "Review the full proposal in Lead on your Mac.").font(DesignTokens.typeFootnote)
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
                    ForEach(Array(card.proposalDetails.enumerated()), id: \.offset) { index, line in
                        Group {
                            if card.display != nil { Text(verbatim: line) }
                            else { markdownText(line) }
                        }
                        .font(index == 0 ? .subheadline : .footnote)
                    }
                    if let said = card.said { Text(verbatim: said).font(.footnote) }
                    if !pending, let word = stateWord {
                        Text(word.text).font(.footnote).accessibilityIdentifier("chat.card.state")
                    }
                }
                if pending, card.destination == nil, card.task == nil, card.direct == nil,
                   !card.canConfirm, card.approval == nil, card.note == nil {
                    Text(card.kind == "control" ? "This card has no phone link." : "Review this proposal in Lead on your Mac.")
                        .font(DesignTokens.typeFootnote).foregroundStyle(ToolrollTheme.muted)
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
            CardActionRow { controls }.padding(.top, 4)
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
struct ChatTaskList: View {
    let cards: [PhoneChatCard]
    let taskLink: (String) -> URL?
    let onOpenTask: (String) -> Void

    var body: some View {
        VStack(spacing: 0) {
            ForEach(cards) { card in
                if let task = card.task {
                    if card.id != cards.first?.id { Divider().padding(.leading, 14) }
                    HStack(spacing: 0) {
                        Button { onOpenTask(task) } label: {
                            HStack(alignment: .firstTextBaseline, spacing: 12) {
                                Text(verbatim: card.label)
                                    .font(.subheadline.weight(.semibold))
                                    .foregroundStyle(ToolrollTheme.ink)
                                    .multilineTextAlignment(.leading)
                                Spacer(minLength: 0)
                                Text(verbatim: card.taskHeadline ?? "Open task")
                                    .font(.subheadline)
                                    .foregroundStyle(ToolrollTheme.muted)
                                    .fixedSize(horizontal: true, vertical: false)
                            }
                            .padding(.vertical, 10)
                            .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
                            .contentShape(Rectangle())
                        }
                        .buttonStyle(.plain)
                        .accessibilityHint("Open task")
                        if let url = taskLink(task) {
                            CardMenu(label: "More: \(card.label)") { CopyLinkButton(url: url) }
                        }
                    }
                    .padding(.horizontal, 14)
                }
            }
        }
        .card(radius: 22)
        .accessibilityElement(children: .contain)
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
            case .lead: "Lead settings"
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

private extension PhoneChatCard {
    var proposalDetails: [String] {
        if let display { return display.lines }
        // Older Macs use this placeholder instead of a preview.
        if kind == "action", lines == ["Full terms and confirmation are shown on the review screen."] { return [] }
        return lines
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
