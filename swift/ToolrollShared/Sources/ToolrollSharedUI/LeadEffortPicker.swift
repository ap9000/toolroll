import SwiftUI
import ToolrollShared

public struct LeadEffortPicker: View {
    let model: LeadModel?
    @Binding var effort: String
    let unavailable: Bool

    public init(model: LeadModel?, effort: Binding<String>, unavailable: Bool) {
        self.model = model
        _effort = effort
        self.unavailable = unavailable
    }

    public var body: some View {
        if let levels = model?.efforts, !levels.isEmpty {
            Picker("Effort", selection: $effort) {
                Text("Auto").tag("auto")
                ForEach(levels, id: \.self) { level in
                    Text(LeadModel.label(for: level)).tag(level)
                }
            }
            .pickerStyle(.menu)
            .accessibilityIdentifier("lead.effort")
        }
        if effort == "persistent" || unavailable {
            Text(effort == "persistent" ? LeadModel.warning : LeadModel.unavailable)
                .font(.footnote).foregroundStyle(.secondary)
                .fixedSize(horizontal: false, vertical: true)
        }
    }
}

public struct LeadModelMenu: View, Equatable {
    public nonisolated static func == (lhs: Self, rhs: Self) -> Bool {
        lhs.current == rhs.current && lhs.warning == rhs.warning && lhs.working == rhs.working &&
            lhs.digest == rhs.digest && lhs.groups == rhs.groups
    }

    public struct Subscription: Identifiable, Equatable, Sendable {
        public let id, label: String
        public let options: [LeadModel]

        public init(_ provider: String, _ label: String, _ options: [LeadModel]) {
            id = provider
            self.label = label
            self.options = options
        }
    }

    let digest: String?
    let groups: [Subscription]
    let current: LeadSelection?
    let warning: Bool
    let working: Bool
    let pick: (LeadSelection) -> Void
    @Environment(\.dynamicTypeSize) private var size

    public init(_ groups: [Subscription], digest: String?, current: LeadSelection?, unavailable: Bool, working: Bool,
                pick: @escaping (LeadSelection) -> Void) {
        self.digest = digest
        self.groups = groups
        self.current = current
        warning = unavailable
        self.working = working
        self.pick = pick
    }

    private func options(_ model: LeadModel, provider: String) -> some View {
        let efforts = ["auto"] + (model.efforts ?? []).filter { $0 != "auto" }
        return ForEach(efforts, id: \.self) { effort in
            let choice = LeadSelection(provider: provider, model: model.value, effort: effort)
            let title = "\(model.label), \(LeadModel.label(for: effort))"
            Button { pick(choice) } label: {
                if choice == current { Label(title, systemImage: "checkmark") }
                else { Text(verbatim: title) }
                if effort == "persistent" { Text(LeadModel.warning) }
            }
            .accessibilityIdentifier("lead.pick.\(provider).\(model.value).\(effort)")
        }
    }

    private var caution: String? {
        current?.effort == "persistent" ? LeadModel.warning : warning ? LeadModel.unavailable : nil
    }

    private var value: String {
        guard let current else { return "Lead model" }
        let group = groups.first { $0.id == current.provider }
        let model = group?.options.first { $0.value == current.model }
        let label = model?.label.components(separatedBy: " · ").first ?? current.model
        let name = current.model == "default" ? "\(group?.label ?? current.provider) default" : label
        return name.isEmpty ? "Choose model" : "\(name), \(LeadModel.label(for: current.effort))"
    }

    public var body: some View {
        VStack(alignment: .leading, spacing: DesignTokens.spaceXs) {
            Menu {
                if let caution { Text(verbatim: caution) }
                ForEach(groups) { group in
                    Section(group.label) {
                        ForEach(group.options) { model in
                            options(model, provider: group.id)
                        }
                    }
                }
            } label: {
                HStack(spacing: DesignTokens.spaceXs) {
                    if caution != nil { Image(systemName: "exclamationmark.triangle") }
                    Text(verbatim: value).lineLimit(size.isAccessibilitySize ? 2 : 1, reservesSpace: true)
                    Image(systemName: "chevron.down").font(DesignTokens.typeCaption)
                }
                .font(DesignTokens.typeFootnote.weight(.medium))
                .foregroundStyle(DesignTokens.textPrimary)
                .frame(minWidth: DesignTokens.targetTouch, minHeight: DesignTokens.targetTouch)
                .contentShape(Rectangle())
            }
            #if os(macOS)
            .menuStyle(.borderlessButton)
            .menuIndicator(.hidden)
            #endif
            .disabled(groups.isEmpty)
            .accessibilityLabel("Lead model")
            .accessibilityValue(value)
            .accessibilityIdentifier("lead.model")
            .accessibilityHint(caution ?? "")
            if working { Text("Changes apply to the next reply.").font(DesignTokens.typeFootnote).foregroundStyle(.secondary) }
        }
    }
}

public extension View {
    func afterLeadFrame(_ ready: Binding<Bool>) -> some View {
        background {
            if !ready.wrappedValue {
                TimelineView(.animation) { frame in
                    Color.clear.onChange(of: frame.date) { ready.wrappedValue = true }
                }
            }
        }
    }
}
