import SwiftUI
import ToolrollShared

private typealias D = DesignTokens

/// One of the Lead's cards that says which agent it told, asked, stopped or filed a task for.
public struct LeadSentCard: Identifiable, Equatable, Sendable {
    public let id: Int
    public let sent: LeadSent
    /// The stop still holds, so the agent can be started again.
    public let stopped: Bool
    public init(id: Int, sent: LeadSent, stopped: Bool = false) {
        self.id = id
        self.sent = sent
        self.stopped = stopped
    }

    var title: String {
        switch sent.act {
        case "asked": "Asked \(sent.name)"
        case "stopped": "Stopped \(sent.name)"
        case "new": "New task for \(sent.name)"
        default: "Told \(sent.name)"
        }
    }
}

/// The Lead's words to its agents, under the reply that sent them. At most three show at first.
public struct LeadSentList: View {
    private let cards: [LeadSentCard]
    private let open: ((String) -> Void)?
    @State private var all = false

    public init(_ cards: [LeadSentCard], open: ((String) -> Void)?) {
        self.cards = cards
        self.open = open
    }

    public var body: some View {
        VStack(alignment: .leading, spacing: D.spaceSm) {
            ForEach(all ? cards : Array(cards.prefix(3))) { card in
                if let answer = card.sent.answer { LeadAnswerRow(card: card, answer: answer, open: open) }
                else { LeadSentRow(card: card, open: open) }
            }
            if !all && cards.count > 3 {
                Button("\(cards.count - 3) more") { all = true }
                    .buttonStyle(.plain)
                    .font(D.typeFootnote.weight(.semibold))
                    .frame(minWidth: D.targetTouch, minHeight: D.targetTouch, alignment: .leading)
                    .contentShape(Rectangle())
                    .accessibilityIdentifier("lead.sent.more")
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }
}

private struct LeadSentRow: View {
    let card: LeadSentCard
    let open: ((String) -> Void)?
    @State private var shown = false
    @Environment(CrewChatModel.self) private var model: CrewChatModel?
    @Environment(\.accessibilityReduceMotion) private var reduced
    @Environment(\.toolrollThemeColors) private var colors

    private var sent: LeadSent { card.sent }
    /// The agent this went to, while it works in a crew this person may write to.
    private var agent: LeadCrewTask? {
        guard sent.act == "told" || sent.act == "asked" else { return nil }
        return model?.agents.first { $0.task == sent.task && model?.writable($0.board) == true }
    }
    private var resends: Bool { sent.again == true && model?.canWrite == true }

    var body: some View {
        VStack(alignment: .leading, spacing: D.spaceMd) {
            Button {
                withAnimation(reduced ? nil : .easeOut(duration: D.motionFast)) { shown.toggle() }
            } label: { summary }
                .buttonStyle(.plain)
                .accessibilityLabel([card.title, sent.status, sent.text].filter { !$0.isEmpty }.joined(separator: ", "))
                .accessibilityValue(shown ? "Expanded" : "Collapsed")
                .accessibilityIdentifier("lead.sent.\(card.id)")
            if shown { details }
            if shown || sent.alert == true { actions }
        }
        .padding(.horizontal, D.spaceLg)
        .padding(.vertical, D.spaceMd)
        .frame(maxWidth: .infinity, alignment: .leading)
        #if os(iOS)
        .background(colors.surfaceCell, in: RoundedRectangle(cornerRadius: D.radiusCard, style: .continuous))
        #else
        .background(colors.surfaceField, in: RoundedRectangle(cornerRadius: D.radiusCard, style: .continuous))
        #endif
        .overlay(
            RoundedRectangle(cornerRadius: D.radiusCard, style: .continuous)
                .strokeBorder(Color.primary.opacity(0.08), lineWidth: 1)
        )
        .accessibilityElement(children: .contain)
    }

    private var summary: some View {
        VStack(alignment: .leading, spacing: D.spaceXs) {
            ViewThatFits(in: .horizontal) {
                HStack(spacing: D.spaceSm) {
                    name.lineLimit(1)
                    Spacer(minLength: D.spaceSm)
                    state
                }
                VStack(alignment: .leading, spacing: D.spaceXs) { name; state }
            }
            if !sent.text.isEmpty {
                Text(verbatim: sent.text).font(D.typeCallout).foregroundStyle(D.textSecondaryOpaque)
                    .lineLimit(shown ? nil : 1).truncationMode(.tail)
                    .multilineTextAlignment(.leading)
                    .fixedSize(horizontal: false, vertical: shown)
            }
        }
        .frame(maxWidth: .infinity, minHeight: D.targetTouch, alignment: .leading)
        .contentShape(Rectangle())
    }

    private var name: some View {
        HStack(spacing: D.spaceSm) {
            Image(systemName: sent.act == "stopped" ? "stop.circle" : sent.act == "new" ? "plus.circle" : "arrow.turn.down.right")
                .foregroundStyle(D.textSecondaryOpaque).accessibilityHidden(true)
            CrewFace(id: sent.provider.isEmpty ? "agent" : sent.provider, size: D.spaceXl)
            Text(verbatim: card.title).font(D.typeCallout.weight(.semibold)).foregroundStyle(D.textPrimary)
        }
    }

    private var state: some View {
        Text(verbatim: sent.status).font(D.typeFootnote)
            .foregroundStyle(sent.alert == true ? D.textNeeds : D.textSecondaryOpaque)
            .fixedSize()
    }

    private var details: some View {
        VStack(alignment: .leading, spacing: D.spaceSm) {
            Divider()
            fact("Sent by", sent.by)
            if let read = sent.readAt.flatMap(Self.time) { fact("Read", read) }
            if let why = sent.why { Text(verbatim: why).font(D.typeFootnote).foregroundStyle(D.textSecondaryOpaque) }
        }
    }

    private func fact(_ label: String, _ value: String) -> some View {
        HStack(alignment: .firstTextBaseline) {
            Text(label).foregroundStyle(D.textSecondaryOpaque)
            Spacer(minLength: D.spaceSm)
            Text(verbatim: value).foregroundStyle(D.textPrimary).multilineTextAlignment(.trailing)
        }
        .font(D.typeFootnote)
        .accessibilityElement(children: .combine)
    }

    private var actions: some View {
        ViewThatFits(in: .horizontal) {
            HStack(spacing: D.spaceSm) { buttons }.fixedSize()
            VStack(alignment: .leading, spacing: D.spaceSm) { buttons }
        }
        .buttonStyle(ThemeButtonStyle(.secondary))
        .disabled(model?.sending == true)
    }

    @ViewBuilder private var buttons: some View {
        if resends, let model {
            Button("Send again") {
                var call = CrewCall("again", write: true)
                call.params.card = card.id
                Task { await model.send(call) }
            }
            .accessibilityIdentifier("lead.sent.again.\(card.id)")
        } else if let agent, let model {
            Button("Change") {
                var call = CrewCall("redirect", board: agent.board, write: true)
                call.params.task = agent.task
                call.params.run = agent.run
                model.compose(CrewDraft(title: "Redirect \(sent.name)", request: call, text: sent.text))
            }
            .accessibilityIdentifier("lead.sent.change.\(card.id)")
        }
        if let open {
            Button(card.stopped ? "Start again" : sent.act == "new" ? "Open task" : "Open \(sent.name)") { open(sent.task) }
                .accessibilityIdentifier("lead.sent.open.\(card.id)")
        }
    }

    private static func time(_ value: String) -> String? {
        let parser = ISO8601DateFormatter()
        parser.formatOptions.insert(.withFractionalSeconds)
        return parser.date(from: value)?.formatted(date: .omitted, time: .shortened)
    }
}
