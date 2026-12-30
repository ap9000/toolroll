import SwiftUI
import ToolrollShared

private typealias D = DesignTokens

/// The crew in the header: its logos, one over the other. A press spreads them out (`CrewFan`).
public struct CrewPile: View {
    let model: CrewChatModel
    @Environment(\.accessibilityReduceMotion) private var reduced
    @Environment(\.accessibilityVoiceOverEnabled) private var voiceOver
    @AccessibilityFocusState(for: .voiceOver) private var focused: Bool
    @Environment(\.toolrollThemeColors) private var colors
    @Environment(\.colorScheme) private var scheme
    private let compact: Bool
    static let shown = 3
    #if os(macOS)
    private let face: CGFloat = 22
    #else
    private let face: CGFloat = 26
    #endif

    public init(_ model: CrewChatModel, compact: Bool = false) {
        self.model = model
        self.compact = compact
    }

    public var body: some View {
        let all = model.pile, front = Array(all.suffix(compact ? 1 : Self.shown)), rest = all.count - front.count
        Button {
            withAnimation(reduced || voiceOver ? nil : .easeOut(duration: D.motionQuick)) { model.openFan(voiceOver: voiceOver) }
        } label: {
            HStack(spacing: -D.spaceXs) {
                ForEach(front, id: \.run) { agent in
                    let state = model.state(agent)
                    CrewFace(id: agent.provider, size: face * 0.62, maximum: face - D.spaceSm)
                        .frame(width: face, height: face)
                        .background(CrewFace.backing(for: agent.provider, scheme: scheme) ?? colors.surfaceField, in: Circle())
                        .background { Circle().fill(colors.surfaceWindow).padding(-2) }
                        .overlay(alignment: .topTrailing) {
                            if state != .working { CrewMark(state: state).font(D.typeCaption).dynamicTypeSize(...DynamicTypeSize.large).offset(x: D.spaceXs, y: -D.spaceXs) }
                        }
                        #if os(macOS)
                        .help("\(model.label(agent)), \(state.word.lowercased())")
                        #endif
                }
                if rest > 0 {
                    Text(verbatim: "+\(rest)").font(D.typeCaption.weight(.semibold)).monospacedDigit()
                        .foregroundStyle(D.textPrimary)
                        .padding(.horizontal, D.spaceXs)
                        .padding(.leading, D.spaceSm)
                        .frame(minWidth: face, minHeight: face)
                        .fixedSize()
                }
            }
            .dynamicTypeSize(...DynamicTypeSize.xxxLarge)
            // The toolbar clips to the label's bounds, and the ring and the mark reach past the logos.
            .padding(.horizontal, D.spaceXs)
            .frame(minWidth: D.targetTouch, minHeight: D.targetTouch)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel(Self.spoken(model))
        .accessibilityHint("Show the agents")
        .accessibilityIdentifier("crew.pile")
        .accessibilityFocused($focused)
        .onAppear {
            if model.restorePileFocus {
                model.restorePileFocus = false
                focused = true
            }
        }
    }

    static func spoken(_ model: CrewChatModel) -> String {
        let count = model.agents.count
        let trouble = model.pile.filter { model.state($0) != .working }
            .map { "\(model.label($0)) has a \(model.state($0).word.lowercased())" }
        return (["Crew, \(count) \(count == 1 ? "agent" : "agents") working"] + trouble).joined(separator: ", ")
    }
}

/// A question or a problem, told apart by shape as well as color.
private struct CrewMark: View {
    let state: CrewState
    var body: some View {
        let problem = state == .problem
        Image(systemName: problem ? "exclamationmark.triangle.fill" : "questionmark.circle.fill")
            .symbolRenderingMode(.palette)
            .foregroundStyle(problem ? D.statusOnFill : D.statusOnNeeds, problem ? D.statusFailed : D.statusNeeds)
            .accessibilityHidden(true)
    }
}

/// The pile, spread out: each agent with its state in words and its Stop, then what the crew has cost.
public struct CrewFan: View {
    let model: CrewChatModel
    @State private var spread = false
    @Environment(\.accessibilityReduceMotion) private var reduced

    public init(_ model: CrewChatModel) { self.model = model }

    @Environment(\.accessibilityVoiceOverEnabled) private var voiceOver
    private var still: Bool { reduced || voiceOver }

    private func motion(_ index: Int) -> Animation? {
        still ? nil : .easeOut(duration: D.motionQuick).delay(Double(min(index, CrewPile.shown)) * 0.03)
    }

    public var body: some View {
        let agents = model.agents
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: D.spaceSm) {
                ForEach(Array(agents.enumerated()), id: \.element.run) { index, agent in
                    CrewChip(model: model, agent: agent)
                        .offset(x: spread || still ? 0 : CGFloat(max(1, CrewPile.shown - index)) * D.space4xl)
                        .opacity(spread || still ? 1 : 0)
                        .animation(motion(index), value: spread)
                    if index == 0 && !model.reach.isEmpty {
                        leadChip.opacity(spread || still ? 1 : 0).animation(motion(0), value: spread)
                    }
                }
                CrewCost(model: model).opacity(spread || still ? 1 : 0).animation(motion(agents.count), value: spread)
            }
            .padding(.trailing, D.spaceXl)
        }
        .scrollBounceBehavior(.basedOnSize, axes: .horizontal)
        .mask {
            HStack(spacing: 0) {
                D.textPrimary
                LinearGradient(colors: [D.textPrimary, .clear], startPoint: .leading, endPoint: .trailing).frame(width: D.spaceXl)
            }
        }
        #if os(iOS)
        .dynamicTypeSize(...DynamicTypeSize.xxxLarge)
        #endif
        .frame(minHeight: D.targetTouch)
        .onAppear { spread = true }
        .accessibilityAction(.escape) { model.closeFan(voiceOver: voiceOver) }
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("crew.fan")
    }

    private var leadChip: some View {
        let on = model.choice == .lead
        return Button { model.choose(on ? nil : .lead) } label: {
            HStack(spacing: D.spaceSm) {
                CrewFace(id: "lead", size: D.spaceXl)
                Text(on ? "Everyone" : "Lead only")
                    .font(D.typeFootnote.weight(.semibold)).foregroundStyle(D.textPrimary)
                    .fixedSize()
            }
            .padding(.horizontal, D.spaceMd)
            .frame(minHeight: D.targetTouch)
            .modifier(CrewSurface())
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityHint(on ? "Message everyone" : "Message only the Lead")
        .accessibilityIdentifier("crew.lead")
    }

}

struct CrewCost: View {
    let model: CrewChatModel
    @State private var showing = false

    var body: some View {
        Button { showing = true } label: {
            VStack(alignment: .leading, spacing: 0) {
                Text(model.knowsSpend ? model.spend : "Cost").font(D.typeFootnote.weight(.medium)).monospacedDigit().foregroundStyle(D.textPrimary)
                Text(model.knowsSpend ? (model.agents.isEmpty ? "spent" : "so far") : "unknown").font(D.typeCaption).foregroundStyle(D.textSecondaryOpaque)
            }
            .fixedSize()
            .padding(.horizontal, D.spaceMd)
            .frame(minWidth: D.targetTouch, minHeight: D.targetTouch)
            .modifier(CrewSurface())
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .popover(isPresented: $showing) {
            VStack(alignment: .leading, spacing: D.spaceSm) {
                Text("Crew spend").font(D.typeHeadline)
                Text(model.spend)
                ForEach(model.costs, id: \.self) { Text($0) }
            }
            .padding(D.spaceLg)
            .presentationCompactAdaptation(.popover)
        }
        .accessibilityLabel("Crew spend, \(model.spend)")
        .accessibilityIdentifier("crew.cost")
    }
}

private struct CrewSurface: ViewModifier {
    @Environment(\.toolrollThemeColors) private var colors
    func body(content: Content) -> some View {
        content.background(colors.surfaceField, in: RoundedRectangle(cornerRadius: D.Radius.small))
    }
}

private struct CrewChip: View {
    let model: CrewChatModel
    let agent: LeadCrewTask
    @AccessibilityFocusState(for: .voiceOver) private var focused: Bool

    var body: some View {
        let stops = model.writable(agent.board), state = model.state(agent), ending = model.stopping.contains(agent.run)
        HStack(spacing: 0) {
            if stops, !ending {
                Button {
                    model.choose(.agent(agent))
                } label: { name(state) }
                    .buttonStyle(.plain)
                    .accessibilityAddTraits(model.choice == .agent(agent) ? .isSelected : [])
                    .accessibilityLabel(spoken(state)).accessibilityHint("Message this agent")
                    .accessibilityIdentifier("crew.agent.\(agent.run)")
                    .accessibilityFocused($focused)
            } else {
                name(state)
                    .accessibilityElement(children: .ignore)
                    .accessibilityLabel(spoken(state))
                    .accessibilityIdentifier("crew.agent.\(agent.run)")
                    .accessibilityFocused($focused)
            }
            if stops {
                Button(role: .destructive) { model.stop(agent) } label: {
                    Image(systemName: "stop").foregroundStyle(D.textPrimary)
                        .frame(width: D.targetTouch, height: D.targetTouch).contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .help("Stop \(crewName(agent.provider))")
                .accessibilityLabel("Stop \(crewName(agent.provider)), \(agent.title)")
                .accessibilityIdentifier("crew.stop.\(agent.run)")
                .disabled(model.sending || ending)
            }
        }
        .padding(.leading, D.spaceMd)
        .padding(.trailing, stops ? 0 : D.spaceMd)
        .modifier(CrewSurface())
        .help(agent.title)
        .onAppear { if model.takeAgentFocus(agent.run) { focused = true } }
    }

    private func word(_ state: CrewState) -> String { model.stopping.contains(agent.run) ? "Stopping" : state.word }
    private func spoken(_ state: CrewState) -> String { "\(crewName(agent.provider)), \(word(state).lowercased()), \(agent.title)" }

    private func name(_ state: CrewState) -> some View {
        HStack(spacing: D.spaceSm) {
            CrewFace(id: agent.provider, size: D.spaceXl)
            VStack(alignment: .leading, spacing: 0) {
                Text(model.label(agent)).font(D.typeFootnote.weight(.semibold)).foregroundStyle(D.textPrimary).lineLimit(1)
                Text(word(state)).font(D.typeCaption)
                    .foregroundStyle(state == .problem ? D.textFailed : state == .question ? D.textNeeds : D.textWorking)
            }
            .frame(maxWidth: 124, alignment: .leading)
        }
        .frame(minWidth: D.targetTouch, minHeight: D.targetTouch)
        .accessibilityShowsLargeContentViewer { Text(verbatim: spoken(state)) }
        .contentShape(Rectangle())
    }
}

public struct CrewFanClose: View {
    let model: CrewChatModel
    @Environment(\.accessibilityReduceMotion) private var reduced
    @Environment(\.accessibilityVoiceOverEnabled) private var voiceOver
    public init(_ model: CrewChatModel) { self.model = model }
    public var body: some View {
        Button {
            withAnimation(reduced || voiceOver ? nil : .easeOut(duration: D.motionQuick)) { model.closeFan(voiceOver: voiceOver) }
        } label: {
            Label("Close the agents", systemImage: "xmark").labelStyle(.iconOnly)
                .frame(minWidth: D.targetTouch, minHeight: D.targetTouch).contentShape(Rectangle())
        }
        #if os(macOS)
        .buttonStyle(.plain)
        #endif
        .accessibilityIdentifier("crew.fan.close")
    }
}

/// "Stop requested" and the like take the title line for three seconds.
public struct CrewNotice: ViewModifier {
    let model: CrewChatModel
    public init(_ model: CrewChatModel) { self.model = model }
    public func body(content: Content) -> some View {
        content.task(id: model.fanned ? nil : model.notice) {
            guard !model.fanned, model.notice != nil else { return }
            try? await Task.sleep(for: .seconds(3))
            if !Task.isCancelled { model.noticeRead() }
        }
    }
}

#if os(macOS)
/// The Mac's chat has no toolbar of its own, so the pile has this line above the conversation.
struct CrewBar: View {
    let model: CrewChatModel
    let handlesEscape: Bool

    var body: some View {
        HStack(spacing: D.spaceSm) {
            if model.fanned && !model.agents.isEmpty {
                CrewFan(model)
                CrewFanClose(model).keyboardShortcut(handlesEscape ? .cancelAction : nil)
            } else {
                if !model.agents.isEmpty { CrewPile(model) }
                else if model.active { CrewCost(model: model) }
                if model.offline {
                    Label("Offline", systemImage: "wifi.slash").font(D.typeCallout).foregroundStyle(D.textSecondaryOpaque)
                    Button("Try again") { Task { await model.reload() } }.font(D.typeCallout)
                } else if let line = model.line {
                    Text(line).font(D.typeCallout).foregroundStyle(D.textSecondaryOpaque).lineLimit(1)
                        .accessibilityIdentifier(model.notice == nil ? "crew.line" : "crew.notice")
                }
                Spacer(minLength: 0)
                Menu { CrewMenu(model) } label: { Label("Crew chat", systemImage: "person.2").font(D.typeCallout) }
                    .menuStyle(.borderlessButton).menuIndicator(.hidden).fixedSize()
                    .accessibilityIdentifier("crew.options")
            }
        }
        .frame(minHeight: D.targetTouch)
        .modifier(CrewNotice(model))
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("crew.viewport")
    }
}
#endif
