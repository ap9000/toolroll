import SwiftUI
import ToolrollCompanionCore

/// One of the lead's proposals: allowlisted reversible cards can be confirmed or dismissed inline (ADR 0006 Slice 3).
/// A card whose terms didn't fit is never shown in part next to an action: it says so and offers only "Open on your Mac".
struct ChatCardView: View {
    let card: PhoneChatCard
    var canAct = false
    var inFlight = false
    let onOpenTask: (String) -> Void
    let onOpenOnMac: (String?) -> Void
    var onConfirm: (() -> Void)? = nil
    var onDismiss: (() -> Void)? = nil

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack(alignment: .firstTextBaseline, spacing: 8) {
                Text(card.label)
                    .font(.subheadline.weight(.semibold))
                    .foregroundStyle(ToolrollTheme.ink)
                    .fixedSize(horizontal: false, vertical: true)
                Spacer(minLength: 8)
                if let word = stateWord {
                    StatusDotLabel(word: word.text, tone: word.tone)
                }
            }
            if card.truncated {
                Text("This proposal is too long to show here. Review it on your Mac.")
                    .font(.footnote)
                    .foregroundStyle(ToolrollTheme.muted)
                    .fixedSize(horizontal: false, vertical: true)
            } else {
                ForEach(Array(card.lines.enumerated()), id: \.offset) { index, line in
                    markdownText(line)
                        .font(index == 0 ? .subheadline : .footnote)
                        .foregroundStyle(index == 0 ? ToolrollTheme.ink : ToolrollTheme.body)
                        .fixedSize(horizontal: false, vertical: true)
                }
                if let said = card.said {
                    Text(said).font(.footnote).foregroundStyle(ToolrollTheme.muted).fixedSize(horizontal: false, vertical: true)
                }
                if let note = card.note {
                    Text(note).font(.footnote).foregroundStyle(ToolrollTheme.muted).fixedSize(horizontal: false, vertical: true)
                }
            }
            ViewThatFits(in: .horizontal) {
                HStack(spacing: 8) { buttons }
                VStack(spacing: 8) { buttons }
            }
            .padding(.top, 2)
        }
        .padding(14)
        .frame(maxWidth: .infinity, alignment: .leading)
        .card(radius: 12)
        .discardingLinks()
        .accessibilityElement(children: .contain)
    }

    @ViewBuilder
    private var buttons: some View {
        if card.truncated {
            Button("Open on your Mac") { onOpenOnMac(card.task) }
                .buttonStyle(OutlineButtonStyle(compact: true))
        } else if card.state == "pending" {
            if card.canConfirm, canAct, let onConfirm {
                Button {
                    onConfirm()
                } label: {
                    if inFlight {
                        ProgressView().controlSize(.small)
                    } else {
                        Text(card.actionLabel ?? "Confirm")
                    }
                }
                .buttonStyle(PillButtonStyle(filled: true))
                .disabled(inFlight)
            } else if let task = card.task {
                Button("Open task") { onOpenTask(task) }
                    .buttonStyle(OutlineButtonStyle(compact: true))
            } else {
                Button("Open on your Mac") { onOpenOnMac(card.task) }
                    .buttonStyle(OutlineButtonStyle(compact: true))
            }
            if canAct, let onDismiss {
                Button("Dismiss") { onDismiss() }
                    .buttonStyle(OutlineButtonStyle(compact: true))
                    .disabled(inFlight)
            } else if card.canConfirm, let task = card.task {
                Button("Open task") { onOpenTask(task) }
                    .buttonStyle(OutlineButtonStyle(compact: true))
            }
        } else if let task = card.task {
            Button("Open task") { onOpenTask(task) }
                .buttonStyle(OutlineButtonStyle(compact: true))
        }
    }

    private var stateWord: (text: String, tone: StateTone)? {
        switch card.state {
        case "pending": return ("Waiting for you", .needs)
        case "confirming": return ("Working on it", .live)
        case "confirmed": return ("Done", .done)
        case "refused": return ("Didn't go through", .failed)
        case "dismissed": return ("Dismissed", .neutral)
        case "expired": return ("Expired", .neutral)
        default: return nil
        }
    }
}
