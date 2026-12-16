import SwiftUI
import ToolrollCompanionCore
import enum ToolrollShared.ChatReplyWords
import ToolrollSharedUI

/// One of the lead's proposals: its terms in full, one primary act and Dismiss (ADR 0006 Slice 3).
///
/// The primary act is what the Mac says the card does here: an allowlisted card confirmed as this iPhone's own tap
/// (a Stop too: its work is kept and it can be resumed); an approval card (approve, accept, resume) opens the Mac's own bound
/// terms before anything is sent; anything else opens its task here, or is "Open on your Mac" when it has none. A card whose terms didn't fit is
/// never shown in part next to an action: it says so and offers only "Open on your Mac".
struct ChatCardView: View {
    let card: PhoneChatCard
    var canAct = false
    var inFlight = false
    /// What happened when this phone tapped it (the Mac's words), until the Mac's copy says where it went.
    var outcome: LeadChatModel.CardOutcome? = nil
    /// Whether an approval here will show the passkey sheet (false while this iPhone's approvals are unlocked).
    var approvalAsksPasskey = true
    let onOpenTask: (String) -> Void
    let onOpenOnMac: (String?) -> Void
    var taskLink: (String) -> URL? = { _ in nil }
    var onDirect: ((String) -> Void)?
    var onConfirm: (() -> Void)? = nil
    var onDismiss: (() -> Void)? = nil
    var onApprove: (() -> Void)? = nil
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    @Environment(\.dynamicTypeSize) private var typeSize

    private var pending: Bool { card.state == "pending" }
    /// Nothing to confirm or approve here, but the card names a task, which opens on this phone.
    private var opensTaskOnly: Bool { card.task != nil && !card.canConfirm && !(card.approval != nil && onApprove != nil) }

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            // At accessibility text sizes the state goes under the title instead of beside it.
            let heading = typeSize.isAccessibilitySize ? AnyLayout(VStackLayout(alignment: .leading, spacing: 4))
                : AnyLayout(HStackLayout(alignment: .firstTextBaseline, spacing: 8))
            heading {
                Text(card.label)
                    .font(.subheadline.weight(.semibold))
                    .foregroundStyle(ToolrollTheme.ink)
                    .fixedSize(horizontal: false, vertical: true)
                    .accessibilityAddTraits(.isHeader)
                    .accessibilityIdentifier(stateWord?.tone == .needs ? "chat.card.waiting" : "chat.card.title")
                if !typeSize.isAccessibilitySize { Spacer(minLength: 8) }
                // A waiting card already shows its button; only a changed state needs a word.
                if let word = stateWord, word.tone != .needs {
                    Text(word.text)
                        .font(.caption)
                        .foregroundStyle(ToolrollTheme.muted)
                        .accessibilityIdentifier("chat.card.state")
                }
            }
            if card.truncated {
                Text("This proposal is too long to show here. Review it on your Mac.")
                    .font(.footnote)
                    .foregroundStyle(ToolrollTheme.muted)
                    .fixedSize(horizontal: false, vertical: true)
            } else if card.direct != nil {
                if let prompt = card.lines.first { DirectPrompt(text: prompt) }
                ForEach(Array(card.lines.dropFirst()), id: \.self) { detail in
                    Text(verbatim: detail).font(.footnote).foregroundStyle(ToolrollTheme.muted)
                }
                if let note = card.note { Text(note).font(.footnote).foregroundStyle(ToolrollTheme.muted) }
            } else {
                ForEach(Array(card.lines.enumerated()), id: \.offset) { index, line in
                    markdownText(line)
                        .font(index == 0 ? .subheadline : .footnote)
                        .foregroundStyle(index == 0 ? ToolrollTheme.ink : ToolrollTheme.body)
                        .fixedSize(horizontal: false, vertical: true)
                }
                if let said = card.said, outcomeIsDone == false {
                    Text(said).font(.footnote).foregroundStyle(ToolrollTheme.muted).fixedSize(horizontal: false, vertical: true)
                }
                // The heading already says "Dismissed": a note that only repeats it is left out.
                if let note = card.note, !(card.state == "dismissed" && note == "Dismissed.") {
                    Text(note).font(.footnote).foregroundStyle(ToolrollTheme.muted).fixedSize(horizontal: false, vertical: true)
                }
            }
            outcomeLine
            controls
        }
        // The buttons' tap height already leaves room under the last row.
        .padding([.top, .horizontal], 14)
        .padding(.bottom, card.truncated || (pending && !outcomeIsDone && canAct) ? 4 : 14)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(ToolrollTheme.isSystemTheme ? ToolrollTheme.raised : ToolrollTheme.surface, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
        .discardingLinks()
        .accessibilityElement(children: .contain)
        .animation(reduceMotion ? nil : interactionSpring, value: outcome)
        .animation(reduceMotion ? nil : interactionSpring, value: inFlight)
    }

    private var outcomeIsDone: Bool { if case .done? = outcome { return true } else { return false } }

    @ViewBuilder
    private var outcomeLine: some View {
        switch outcome {
        case .done(let words)?:
            Label { Text(words) } icon: { Image(systemName: "checkmark.circle.fill") }
                .font(.footnote.weight(.medium))
                .foregroundStyle(ToolrollTheme.ink)
                .fixedSize(horizontal: false, vertical: true)
        case .refused(let words)? where card.showsTapRefusal:
            Label { Text(words) } icon: { Image(systemName: "exclamationmark.circle") }
                .font(.footnote)
                .foregroundStyle(ToolrollTheme.danger)
                .fixedSize(horizontal: false, vertical: true)
                .accessibilityLabel("Didn't go through. \(words)")
        default:
            EmptyView()
        }
    }

    // MARK: Controls

    @ViewBuilder
    private var controls: some View {
        if let direct = card.direct {
            if let id = direct.threadId, let onDirect {
                Button("Open chat") { onDirect(id) }.buttonStyle(CardTextButtonStyle())
            } else if pending || card.state == "confirming" {
                HStack {
                    if inFlight {
                        ProgressView().frame(minHeight: 44)
                    } else if direct.stamp != nil, onDirect != nil, card.lines.first?.isEmpty == false, let onConfirm {
                        Button(action: onConfirm) {
                            Text(card.state == "confirming" ? "Try again" : direct.reply ? "Send" : "Start chat")
                                .font(.subheadline.weight(.semibold))
                                .themedProminentForeground()
                        }
                            .buttonStyle(.borderedProminent)
                            .frame(minHeight: 44)
                            .disabled(!canAct)
                    }
                    Spacer()
                    if pending, let onDismiss {
                        Menu {
                            Button("Dismiss", systemImage: "xmark", action: onDismiss)
                        } label: {
                            Image(systemName: "ellipsis").frame(width: 44, height: 44)
                        }
                        .accessibilityLabel("Chat options")
                        .disabled(!canAct || inFlight)
                    }
                }
            }
        } else if card.truncated {
            Button { onOpenOnMac(card.task) } label: { Label("Open on Mac", systemImage: "arrow.up.right") }
                .buttonStyle(.borderless).frame(minHeight: 44)
                .font(.subheadline.weight(.semibold)).modifier(ActionLabelFit(wraps: typeSize.isAccessibilitySize))
        } else if pending && !outcomeIsDone {
            VStack(alignment: .leading, spacing: 6) {
                // At accessibility text sizes the two actions stack, so the row never runs past the screen's edge.
                let actions = typeSize.isAccessibilitySize ? AnyLayout(VStackLayout(alignment: .leading, spacing: 8)) : AnyLayout(HStackLayout(spacing: 14))
                HStack(spacing: 14) {
                    actions {
                        primary
                        if let task = card.task, !opensTaskOnly {
                            Button { onOpenTask(task) } label: {
                                Text("Open task").frame(minHeight: 44).contentShape(Rectangle())
                            }
                            .buttonStyle(.borderless)
                            .font(.subheadline)
                        }
                    }
                    Spacer(minLength: 0)
                    if let onDismiss {
                        Menu {
                            if let url = card.task.flatMap(taskLink) { CopyLinkButton(url: url) }
                            Button("Dismiss", systemImage: "xmark") { onDismiss() }
                                .disabled(!canAct || inFlight)
                        } label: {
                            Text("More")
                                .font(.subheadline)
                                .frame(minWidth: 44, minHeight: 44)
                                .contentShape(Rectangle())
                        }
                        .buttonStyle(.borderless)
                        .foregroundStyle(ToolrollTheme.muted)
                        .accessibilityLabel("More: \(card.label)")
                    }
                }
                if !canAct && (card.canConfirm || card.approval != nil) {
                    Text("Cards wait until your Mac is back.")
                        .font(.caption)
                        .foregroundStyle(ToolrollTheme.muted)
                }
            }
            .padding(.top, 2)
        } else if let task = card.task {
            Button("Open task") { onOpenTask(task) }
                .buttonStyle(CardTextButtonStyle())
        }
    }

    @ViewBuilder
    private var primary: some View {
        if inFlight {
            HStack(spacing: 10) {
                ProgressView()
                Text(card.approval != nil ? "Checking with your Mac…" : "Confirming…")
                    .font(.subheadline.weight(.semibold))
                    .foregroundStyle(ToolrollTheme.body)
            }
            .frame(minHeight: 44)
            .accessibilityElement(children: .combine)
        } else if let approval = card.approval, let onApprove {
            Button { onApprove() } label: {
                Group {
                    if approvalAsksPasskey {
                        Label(approval.label, systemImage: "person.badge.key")
                    } else {
                        Text(approval.label)
                    }
                }
                .frame(minHeight: 44)
                .contentShape(Rectangle())
            }
            .buttonStyle(.borderless)
            .font(.subheadline.weight(.semibold))
            .modifier(ActionLabelFit(wraps: typeSize.isAccessibilitySize))
            .disabled(!canAct)
            .accessibilityLabel("\(approvalAsksPasskey ? "\(approval.label) with passkey" : approval.label): \(card.label)")
            .accessibilityHint("Shows what your Mac would \(approval.label.lowercased()) first.")
        } else if card.canConfirm, let onConfirm {
            Button {
                onConfirm()
            } label: {
                Group {
                    if card.needsUnlock && approvalAsksPasskey {
                        Label(card.actionLabel ?? "Confirm", systemImage: "person.badge.key")
                    } else {
                        Text(card.actionLabel ?? "Confirm")
                    }
                }
                .frame(minHeight: 44)
                .contentShape(Rectangle())
            }
            .buttonStyle(.borderless)
            .font(.subheadline.weight(.semibold))
            .modifier(ActionLabelFit(wraps: typeSize.isAccessibilitySize))
            .disabled(!canAct)
            .accessibilityLabel("\(card.actionLabel ?? "Confirm"): \(card.label)")
            .accessibilityHint("Your Mac confirms it as your tap from this \(CompanionDeviceName.current).")
        } else if opensTaskOnly, let task = card.task {
            Button { onOpenTask(task) } label: {
                Text("Open task").frame(minHeight: 44).contentShape(Rectangle())
            }
            .buttonStyle(.borderless)
            .font(.subheadline.weight(.semibold))
        } else {
            Button { onOpenOnMac(nil) } label: { Label("Open on Mac", systemImage: "arrow.up.right") }
                .buttonStyle(.borderless).frame(minHeight: 44)
                .font(.subheadline.weight(.semibold)).modifier(ActionLabelFit(wraps: typeSize.isAccessibilitySize))
                .accessibilityHint("This card can't be confirmed from this \(CompanionDeviceName.current).")
        }
    }

    private var stateWord: (text: String, tone: WorkTone)? {
        if inFlight { return ("Working on it", .live) }
        if outcomeIsDone, card.state == "pending" { return ("Done", .done) }
        if card.showsTapRefusal, case .refused? = outcome { return ("Didn't go through", .failed) }
        switch card.state {
        case "pending": return (ChatReplyWords.cardState("pending"), .needs)
        case "confirming" where card.direct?.stamp != nil: return nil
        case "confirming": return ("Working on it", .live)
        case "confirmed" where card.direct?.held == true: return ("Held", .neutral)
        case "confirmed" where card.direct?.queued == true: return ("Waiting", .live)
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
    var taskCard: (String) -> ThreadCard? = { _ in nil }

    var body: some View {
        VStack(spacing: 0) {
            ForEach(cards) { card in
                if let task = card.task {
                    if card.id != cards.first?.id { Divider().padding(.leading, 14) }
                    HStack(spacing: 0) {
                        if let live = taskCard(task) {
                            LiveThreadCard(card: live) { onOpenTask(task) }.padding(14)
                        } else {
                            Button { onOpenTask(task) } label: {
                                VStack(alignment: .leading, spacing: 4) {
                                    Text(card.label)
                                        .font(.subheadline.weight(.semibold))
                                        .foregroundStyle(ToolrollTheme.ink)
                                        .multilineTextAlignment(.leading)
                                    Text(card.actionLabel ?? "Open task")
                                        .font(.subheadline)
                                        .foregroundStyle(.tint)
                                }
                                .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
                                .padding(.vertical, 12)
                                .padding(.leading, 14)
                                .contentShape(Rectangle())
                            }
                            .buttonStyle(.plain)
                            .accessibilityLabel("\(card.actionLabel ?? "Open task"): \(card.label)")
                        }
                        if let url = taskLink(task) {
                            Menu { CopyLinkButton(url: url) } label: {
                                Image(systemName: "ellipsis")
                                    .frame(width: 44, height: 44)
                                    .contentShape(Rectangle())
                            }
                            .buttonStyle(.borderless)
                            .foregroundStyle(ToolrollTheme.muted)
                            .accessibilityLabel("More: \(card.label)")
                        }
                    }
                }
            }
        }
        .background(ToolrollTheme.isSystemTheme ? ToolrollTheme.raised : ToolrollTheme.surface, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
        .accessibilityElement(children: .contain)
    }
}

private struct CopyLinkButton: View {
    let url: URL
    var body: some View {
        Button("Copy link", systemImage: "link") { UIPasteboard.general.url = url }
    }
}

/// A card's secondary act: ink text, no box, a 44pt tap target.
struct CardTextButtonStyle: ButtonStyle {
    @Environment(\.isEnabled) private var isEnabled

    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .font(.subheadline.weight(.semibold))
            .foregroundStyle(isEnabled ? ToolrollTheme.ink : ToolrollTheme.subtle)
            .frame(minHeight: 44)
            .contentShape(Rectangle())
            .opacity(configuration.isPressed ? 0.6 : 1)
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
                        Divider()
                        Text("The lead's card")
                            .font(.footnote.weight(.semibold))
                            .foregroundStyle(ToolrollTheme.muted)
                        ForEach(Array(pending.card.lines.enumerated()), id: \.offset) { _, line in
                            markdownText(line).font(.footnote).foregroundStyle(ToolrollTheme.body).fixedSize(horizontal: false, vertical: true)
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
            .navigationTitle(title)
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("Cancel", action: onCancel).disabled(pending.working && pending.prepared != nil) }
            }
            .safeAreaInset(edge: .bottom) {
                if let prepared = pending.prepared, let act = pending.card.approval {
                    Button(action: onConfirm) {
                        if pending.working {
                            ProgressView().tint(ToolrollTheme.onInk)
                        } else if prepared.asksPasskey {
                            Label("\(act.label) with passkey", systemImage: "person.badge.key")
                        } else {
                            Text(act.label)
                        }
                    }
                    .buttonStyle(SignalButtonStyle())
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

/// A card action's label stays on one line at its own width, except at accessibility text sizes, where it may wrap
/// within the card instead of pushing past the screen's edge.
private struct ActionLabelFit: ViewModifier {
    let wraps: Bool
    func body(content: Content) -> some View {
        if wraps {
            content.fixedSize(horizontal: false, vertical: true)
        } else {
            content.lineLimit(1).fixedSize()
        }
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
                Button(expanded ? "Less" : "More") { expanded.toggle() }
                    .accessibilityIdentifier("direct.prompt.more")
                    .buttonStyle(CardTextButtonStyle())
            }
        }
        .font(.subheadline)
    }
}
