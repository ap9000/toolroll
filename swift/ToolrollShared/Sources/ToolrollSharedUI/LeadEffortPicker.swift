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
