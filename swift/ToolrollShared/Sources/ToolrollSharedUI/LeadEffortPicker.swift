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
            lhs.digest == rhs.digest && lhs.groups == rhs.groups && lhs.failure == rhs.failure &&
            (lhs.presented == nil) == (rhs.presented == nil) && lhs.mark == rhs.mark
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
    let presented: Binding<Bool>?
    let failure: String?
    let mark: Image?
    let pick: (LeadSelection) -> Void
    @Environment(\.dynamicTypeSize) private var size

    /// `presented`: opens as a sheet of its own, which can be opened before the choices are read. `mark`: shown instead of the
    /// name where the row has other controls.
    public init(_ groups: [Subscription], digest: String?, current: LeadSelection?, unavailable: Bool, working: Bool,
                presented: Binding<Bool>? = nil, failure: String? = nil, mark: Image? = nil, pick: @escaping (LeadSelection) -> Void) {
        self.digest = digest
        self.groups = groups
        self.current = current
        warning = unavailable
        self.working = working
        self.presented = presented
        self.failure = failure
        self.mark = mark
        self.pick = pick
    }

    private func options(_ model: LeadModel, provider: String) -> some View {
        let efforts = ["auto"] + (model.efforts ?? []).filter { $0 != "auto" }
        return ForEach(efforts, id: \.self) { effort in
            let choice = LeadSelection(provider: provider, model: model.value, effort: effort)
            let title = "\(model.label), \(LeadModel.label(for: effort))"
            Button { presented?.wrappedValue = false; pick(choice) } label: {
                if presented != nil {
                    VStack(alignment: .leading, spacing: DesignTokens.spaceXs) {
                        HStack {
                            Text(verbatim: title)
                            if choice == current { Image(systemName: "checkmark").accessibilityLabel("Selected") }
                        }
                        if effort == "persistent" { Text(LeadModel.warning).font(DesignTokens.typeFootnote) }
                    }
                    .frame(maxWidth: .infinity, minHeight: homeTarget, alignment: .leading)
                    .contentShape(Rectangle())
                } else {
                    if choice == current { Label(title, systemImage: "checkmark") }
                    else { Text(verbatim: title) }
                    if effort == "persistent" { Text(LeadModel.warning) }
                }
            }
            .accessibilityIdentifier("lead.pick.\(provider).\(model.value).\(effort)")
        }
    }

    private var caution: String? {
        current?.effort == "persistent" ? LeadModel.warning : warning ? LeadModel.unavailable : nil
    }

    private var value: String { name + (effort.map { ", " + $0 } ?? "") }

    private var effort: String? {
        guard let current, name != "Choose model" else { return nil }
        return LeadModel.label(for: current.effort)
    }

    private var name: String {
        guard let current else { return presented == nil ? "Lead model" : "Model & effort" }
        let group = groups.first { $0.id == current.provider }
        let model = group?.options.first { $0.value == current.model }
        let label = model?.label.components(separatedBy: " · ").first ?? current.model
        let name = current.model == "default" ? "\(group?.label ?? current.provider) default" : label
        return name.isEmpty ? "Choose model" : name
    }

    private var choices: some View {
        ForEach(groups) { group in
            Section(group.label) {
                ForEach(group.options) { model in
                    options(model, provider: group.id)
                }
            }
        }
    }

    @ViewBuilder private var chip: some View {
        if let mark {
            HStack(spacing: DesignTokens.spaceXs) {
                if caution != nil { Image(systemName: "exclamationmark.triangle") }
                mark.resizable().scaledToFit().frame(width: 20, height: 20)
                Image(systemName: "chevron.down").font(DesignTokens.typeCaption)
            }
            .foregroundStyle(DesignTokens.textPrimary)
            .padding(.horizontal, DesignTokens.spaceXs)
            .frame(minWidth: homeTarget, minHeight: homeTarget)
            .contentShape(Rectangle())
            .homeControlSize("Lead model: " + value)
        } else { named }
    }

    private var named: some View {
        HStack(spacing: DesignTokens.spaceXs) {
            if caution != nil { Image(systemName: "exclamationmark.triangle") }
            #if os(iOS)
            // With little room the model's name is cut, never the effort.
            HStack(spacing: 0) {
                Text(verbatim: name).lineLimit(1)
                if let effort { Text(verbatim: ", " + effort).lineLimit(1).layoutPriority(1) }
            }
            #else
            Text(verbatim: value).lineLimit(size.isAccessibilitySize ? 2 : 1, reservesSpace: true)
            #endif
            Image(systemName: "chevron.down").font(DesignTokens.typeCaption)
        }
        .font(DesignTokens.typeFootnote.weight(.medium))
        .foregroundStyle(DesignTokens.textPrimary)
        .padding(.horizontal, DesignTokens.spaceMd)
        .frame(minHeight: homeTarget)
        .background(DesignTokens.surfaceRaised, in: Capsule())
        .contentShape(Capsule())
        .homeControlSize("Lead model: " + value)
    }

    public var body: some View {
        VStack(alignment: .leading, spacing: DesignTokens.spaceXs) {
            Group {
                if let presented {
                    Button { presented.wrappedValue = true } label: { chip }
                        .buttonStyle(.plain)
                        .popover(isPresented: presented) {
                            ScrollView {
                                VStack(alignment: .leading, spacing: DesignTokens.spaceXs) {
                                    if working && mark != nil { note }
                                    if let failure { Text(verbatim: failure) }
                                    else if groups.isEmpty { ProgressView("Loading models…") }
                                    else {
                                        if let caution { Text(verbatim: caution).font(DesignTokens.typeFootnote).foregroundStyle(.secondary) }
                                        choices
                                    }
                                }
                                .buttonStyle(.plain)
                                .padding(DesignTokens.spaceLg)
                            }
                            #if os(macOS)
                            .frame(width: 380, height: 400)
                            #else
                            .presentationDetents([.medium, .large])
                            .presentationDragIndicator(.visible)
                            #endif
                        }
                } else {
                    Menu {
                        if let caution { Text(verbatim: caution) }
                        choices
                    } label: { chip }
                    #if os(macOS)
                    .menuStyle(.borderlessButton)
                    .menuIndicator(.hidden)
                    #endif
                    .disabled(groups.isEmpty)
                }
            }
            .accessibilityLabel("Lead model")
            .accessibilityValue(value)
            .accessibilityIdentifier("lead.model")
            .accessibilityHint(caution ?? "")
            if working && mark == nil { note }
        }
    }

    private var note: some View {
        Text("Changes apply to the next reply.").font(DesignTokens.typeFootnote).foregroundStyle(.secondary)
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
