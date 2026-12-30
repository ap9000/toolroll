import SwiftUI
import ToolrollShared

private typealias D = DesignTokens

/// Who the person chose for the next message, in place of everyone in the crew.
public enum CrewChoice: Equatable, Sendable {
    case undecided
    case lead
    case job(LeadMessageCrew)
    case agent(LeadCrewTask)
}

/// Who a message goes to now, as the message box says it.
public struct CrewBox: Equatable, Sendable {
    /// Nil without a crew: the box keeps its own words.
    public var placeholder: String?
    public var note: String?
    public var sends = true
    /// The Lead and every agent of this job get the message.
    public var crew: LeadMessageCrew?
    /// Only this agent gets it.
    public var agent: LeadCrewTask?
    static let everyone = 2_000, one = 4_000
}

public extension CrewChatModel {
    func box(_ text: String, files: Bool = false) -> CrewBox {
        let length = text.trimmingCharacters(in: .whitespacesAndNewlines).utf16.count
        if case .agent(let agent) = choice {
            let name = crewName(agent.provider)
            var box = CrewBox(placeholder: "Message \(recipient(agent))", agent: agent)
            if !works(agent) { box.note = "\(name) isn’t working any more. Choose who gets this." }
            else if files { box.note = "\(name) can’t get files here. Remove them, or message the Lead." }
            else if length > CrewBox.one { box.note = "Shorten this to 4,000 characters for \(name)." }
            box.sends = box.note == nil && !sending
            return box
        }
        if mustChoose { return CrewBox(sends: false) }
        if choice == .lead { return CrewBox(placeholder: "Message Lead") }
        if case .job = choice, to == nil {
            return CrewBox(placeholder: "Choose a recipient", note: "This job ended. Choose who gets your draft.", sends: false)
        }
        guard let job = to else { return CrewBox(placeholder: agents.isEmpty ? nil : "Message Lead") }
        if files { return CrewBox(placeholder: "Message Lead", note: "Files go to the Lead only.") }
        if length > CrewBox.everyone { return CrewBox(placeholder: "Message Lead", note: "Over 2,000 characters, this goes to the Lead only.") }
        return CrewBox(placeholder: reach.count > 1 ? "Message everyone on \(job.job)" : "Message everyone", crew: job)
    }

    /// The next message goes to one agent. It gets it as a redirect, and the box starts over once it was sent (`told`).
    func tell(_ agent: LeadCrewTask, _ text: String) async {
        guard choice == .agent(agent), works(agent), box(text).sends,
              !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return }
        var call = CrewCall("redirect", board: agent.board, write: true)
        call.params.task = agent.task
        call.params.run = agent.run
        call.params.note = text.trimmingCharacters(in: .whitespacesAndNewlines)
        await send(repeating(call))
    }
}

extension CrewChatModel {
    /// The crew a message to everyone goes to.
    var to: LeadMessageCrew? {
        if choice == .undecided { return nil }
        if case .job(let job) = choice { return reach.first { $0.board == job.board } }
        return reach.first
    }

    func works(_ agent: LeadCrewTask) -> Bool {
        writable(agent.board) && agents.contains { $0.board == agent.board && $0.task == agent.task && $0.run == agent.run }
            && !stopping.contains(agent.run)
    }

    func recipient(_ agent: LeadCrewTask) -> String {
        let name = label(agent)
        guard Set(agents.map(\.board)).count > 1,
              let job = jobs.first(where: { $0.board == agent.board }) else { return name }
        let twins = agents.count { $0.board == agent.board && $0.provider == agent.provider } > 1
        let direct = crewName(agent.provider) + " on " + job.name
        return twins ? direct + " · " + agent.title : direct
    }
}

/// The line above the message box that names who gets the message, when that isn't simply everyone.
public struct CrewTo: View {
    let model: CrewChatModel
    public init(_ model: CrewChatModel) { self.model = model }

    public var body: some View {
        if (model.choice != nil && model.choice != .undecided) || model.mustChoose || model.reach.count > 1 {
            HStack(spacing: D.spaceXs) {
                if model.reach.count > 1 || requiresChoice {
                    Menu {
                        ForEach(model.reach, id: \.board) { job in
                            Button { model.choose(.job(job)) } label: { mark("Everyone on \(job.job)", on: isJob(job)) }
                        }
                        Button { model.choose(.lead) } label: { mark("Only the Lead", on: model.choice == .lead) }
                    } label: {
                        HStack(spacing: D.spaceXs) {
                            name
                            Image(systemName: "chevron.up.chevron.down").font(D.typeCaption).foregroundStyle(D.textSecondaryOpaque)
                        }
                        .frame(minHeight: target).contentShape(Rectangle())
                    }
                    #if os(macOS)
                    .menuStyle(.borderlessButton).menuIndicator(.hidden)
                    #endif
                    .accessibilityLabel(recipientLabel).accessibilityHint("Choose who gets the message")
                    .accessibilityIdentifier("crew.to")
                } else {
                    name.accessibilityElement(children: .combine).accessibilityIdentifier("crew.to")
                }
                Spacer(minLength: 0)
                if model.choice != nil && !requiresChoice {
                    Button { model.choose(nil) } label: {
                        Label(model.reach.isEmpty ? "Message the Lead instead" : "Message everyone instead", systemImage: "xmark").labelStyle(.iconOnly)
                            .font(D.typeFootnote).foregroundStyle(D.textSecondaryOpaque)
                            .frame(width: target, height: target).contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .accessibilityIdentifier("crew.to.clear")
                }
            }
            .padding(.vertical, -D.spaceSm)
        }
    }

    #if os(iOS)
    private let target = D.targetTouch
    #else
    private let target = D.targetDesktop
    #endif

    private var requiresChoice: Bool {
        if model.mustChoose { return true }
        if case .job = model.choice { return model.to == nil }
        return false
    }

    private var name: some View {
        HStack(spacing: D.spaceXs + 2) {
            if case .agent(let agent) = model.choice { CrewFace(id: agent.provider, size: 16) }
            else if model.choice == .lead { CrewFace(id: "lead", size: 16) }
            Text(verbatim: recipientLabel).font(D.typeFootnote.weight(.medium)).foregroundStyle(D.textPrimary)
                .fixedSize(horizontal: false, vertical: true).multilineTextAlignment(.leading)
        }
    }

    private var recipientLabel: String {
        switch model.choice {
        case .undecided: "Choose a recipient"
        case .lead: "To the Lead only"
        case .agent(let agent): "To " + model.recipient(agent)
        case .job(let job): "To everyone on \(job.job)"
        case nil: model.to.map { "To everyone on \($0.job)" } ?? "To the Lead only"
        }
    }

    private func isJob(_ job: LeadMessageCrew) -> Bool {
        switch model.choice {
        case .lead, .agent: false
        default: model.to?.board == job.board
        }
    }

    @ViewBuilder private func mark(_ words: String, on: Bool) -> some View {
        if on { Label(words, systemImage: "checkmark") } else { Text(verbatim: words) }
    }
}

public extension LeadMessageCrew {
    /// Over the person's message in the chat.
    var receipt: String { "To everyone on \(job)" }
}
