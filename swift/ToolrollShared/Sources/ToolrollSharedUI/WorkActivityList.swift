import SwiftUI
import ToolrollShared

public struct WorkActivityList: View {
    #if os(macOS)
    @Environment(\.toolrollThemeColors) private var colors
    @Environment(\.toolrollThemedSurfaces) private var themed
    @Environment(\.toolrollSecondary) private var secondary
    #else
    private let secondary = DesignTokens.textSecondary
    #endif
    private let entries: [WorkActivity]
    private let select: (String) -> Void

    public init(_ entries: [WorkActivity], select: @escaping (String) -> Void) {
        self.entries = entries
        self.select = select
    }

    public var body: some View {
        if entries.isEmpty {
            ContentUnavailableView("No recent activity", systemImage: Vocabulary.Symbols.inbox)
        } else {
            List {
                ForEach(WorkActivity.Section.allCases, id: \.self) { section in
                    let rows = entries.filter { $0.section == section }
                    if !rows.isEmpty {
                        Section(section.rawValue) {
                            ForEach(rows) { item in
                                Button {
                                    select(item.id)
                                } label: {
                                    HStack {
                                        WorkStatusSymbol(item.tone)
                                        VStack(alignment: .leading, spacing: 2) {
                                            Text(verbatim: item.title).font(.body.weight(.medium))
                                            if let project = item.project {
                                                Text(verbatim: project).font(.footnote).foregroundStyle(secondary)
                                            }
                                        }
                                        Spacer(minLength: 0)
                                    }
                                    .multilineTextAlignment(.leading)
                                    .frame(minHeight: 44)
                                    .contentShape(Rectangle())
                                }
                                .buttonStyle(.plain)
                                .accessibilityIdentifier("activity.task.\(item.id)")
                                .accessibilityValue(item.tone == .failed ? "Failed" : section.rawValue)
                            }
                            .listRowSeparator(.hidden)
                            #if os(macOS)
                            .listRowBackground(themed ? colors.surfaceCell : nil)
                            #endif
                        }
                        .textCase(nil)
                    }
                }
            }
        }
    }
}
