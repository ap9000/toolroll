import SwiftUI
import ToolrollShared

public struct ToolDiagnosticsSection: View {
    private let reports: [ToolDiagnostic]
    @State private var copied: ToolDiagnostic?

    public init(_ reports: [ToolDiagnostic]?) {
        self.reports = reports ?? []
    }

    public var body: some View {
        if !reports.isEmpty {
            Section("Tool diagnostics") {
                ForEach(reports) { report in
                    let isCopied = copied == report
                    DisclosureGroup {
                        VStack(alignment: .leading, spacing: DesignTokens.spaceSm) {
                            Text(verbatim: report.source)
                                .font(DesignTokens.typeFootnote)
                                .foregroundStyle(.secondary)
                            Text(verbatim: report.error)
                                .font(DesignTokens.typeBody)
                                .textSelection(.enabled)
                            Button(isCopied ? "Copied" : "Copy report", systemImage: isCopied ? "checkmark" : "doc.on.doc") {
                                let text = "\(report.source)\n\(report.error)\nReports: \(report.count)"
                                #if os(macOS)
                                NSPasteboard.general.clearContents()
                                guard NSPasteboard.general.setString(text, forType: .string) else { copied = nil; return }
                                #else
                                UIPasteboard.general.string = text
                                #endif
                                copied = report
                            }
                            .buttonStyle(.borderless)
                            .accessibilityLabel(isCopied ? "Report copied for \(report.tool)" : "Copy report for \(report.tool)")
                            #if os(iOS)
                            .frame(minHeight: DesignTokens.targetTouch)
                            #endif
                        }
                        .fixedSize(horizontal: false, vertical: true)
                    } label: {
                        HStack {
                            Text(verbatim: report.tool).fixedSize(horizontal: false, vertical: true)
                            Spacer()
                            Text("×\(report.count)").monospacedDigit().foregroundStyle(.secondary)
                                .accessibilityLabel("Reports: \(report.count)")
                        }
                    }
                }
            }
        }
    }
}
